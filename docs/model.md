---
title: Understand the data model
sidebar_label: Data model
description: Choose a record class, interpret identity and validity, and validate a parser's output against the registry.
---

# Understand the data model

A charging station can have several plugs, a price schedule and a changing number of free charge points. To display the site once and keep its status current, keep these parts separate.

## Records

| Class         | Example                                                                  | Read it at             |
| ------------- | ------------------------------------------------------------------------ | ---------------------- |
| `feature`     | A charging site with charge points (`evse`) and connectors as components | `/features`            |
| `observation` | A charge point's current `charging.evse_status`                          | `/observations/latest` |
| `offer`       | An energy tariff applying to a site or component                         | `/offers`              |
| `situation`   | Roadworks affecting the approach to the site                             | `/situations`          |

For the first three together, use [feature expansions](api.md#find-facilities-and-readings). Records share location, provenance and time fields. Kind, type and subtype describe a situation, feature or offer. A property identifies what an observation measures. A domain can contain several record classes.

### Fields to read with care

- `validity.status` is the state the publisher declared. It doesn't say whether a record applies now. An `active` closure can start tomorrow or apply only at night. Evaluate `start`, `end`, `periods` and `exceptions` for that.
- `freshness.expiresAt` ends a record as well. Don't use it after that instant, even if `validity.end` is later.
- Texts such as a situation's `headline` and a feature's `name` are lists of `{lang, text}`. The first entry is in the source's main language. `machine: true` marks a machine translation.
- A reading's `result` has a `type`, which says what other fields it has. A `quantity` has a `value` and a `unit`, a `money` result an `amount` and a `currency`. Any property can also give `unknown` or `not_applicable`, which have no value. Don't read either as zero.
- Amounts of money are decimal numbers in a string, such as `"1.759"`.
- `phenomenonTime` is either one `instant` or a period with `start` and `end`.

### IDs

Treat `oc:<class>:<namespace>:<localId>` as opaque. The namespace usually identifies a source. Locally originated records can use the instance ID. A local ID can contain colons. Use `parseRecordId` to split it. Keep the publisher's native ID in provenance. `provenance.sourceFormat` names the format the record was read from, such as `datex2`. It is a label of 1 to 64 lower-case letters, digits and single hyphens. An instance can store and exchange a record whose format it has no parser for, and the label grants no rights. `sourceRecordId` escapes percent signs and line breaks and uses a digest when an ID would exceed the 512-byte limit for revisioned records.

An observation ID derives from its namespace, subject, property, qualifiers and phenomenon start time, plus issue time for a forecast. Equivalent instants with different offsets give the same ID. A series survives changes to the current reading's ID.

`canonicalId` identifies a record across instances. It derives from the normalized namespace and local ID. It differs from the cluster ID that groups several publishers' descriptions of one site.

### Identity linking

`proposeLink` compares authoritative identifiers first. Conflicting IDs in the same scheme can rule out a link. Spatial matches need precise locations, compatible types and enough evidence from distance, name, operator or address. For example, the same operator can run two charging sites on a street. Its name alone can only support a link within 50 metres. Inconclusive pairs can stay pending.

Every pair across two clusters must link before `canonicalClusters` combines them. An unlinked feature forms its own cluster. When you request `canonical=1`, only members visible to your scope contribute components and credits. `provenance.derivedFrom` lists contributing records and `provenance.mergedSources` carries their credits. Preserve those [credits](licensing.md) alongside the survivor's.

### Access modes

A bulk source publishes on a schedule. An on-demand record carries `freshness.expiresAt` and stays out of revision history, observation history, federation and the public archive. An [interactive operator search](api.md#when-a-read-contacts-a-publisher) can refresh its area.

## Roads

Use the situation's classification for what happened, `causes` for why and `effects` for what it changes. A single roadworks situation might have a daytime speed limit and a night closure, each with a separate validity interval, vehicle applicability, direction and geometry. Check the effect's own validity first, then its phase and the parent situation. `effectStateAt` evaluates the schedule at the requested instant.

A source can report restricted lanes without saying that any lane is closed. Keep `lanesRestricted` separate from `lanesClosed`. A missing vehicle condition, partial normalization, unsupported measure or requested action can block [routing](routing.md) even though a report remains visible. Preserve the publisher's stated severity, including an explicit rating of no impact. A missing rating may be derived from the effects or remain unknown.

DATEX II records about the same event can become effects with their own `sourceRecordRef`, the record's id and version as `<id>/<version>`. Without a version nothing follows the slash. Distinct events can share a `groupId`. This assembly within a feed differs from [combining reports for display](situation-deduplication.md).

### Reported linear distances

`location.linear.reportedLengthM` is the stated affected length in metres. It can coexist with a starting kilometre and no endpoint. Road section breaks or resets can invalidate an endpoint computed by addition. See [location references](tmc-location-tables.md).

## Facilities and sensors

- A parking site's areas and spaces have their own capacities and readings. A fuel price is a timestamped value for a product, while a structured tariff is an offer. Regional averages can use an area as the subject.
- A traffic site or weather station can have multiple `sensor_channel` components. Keep lane, vehicle class, measurement interval and surface sensor separate. A sign face can show text or a graphic. A camera's configured view doesn't establish that its image is current or licensed for reuse.
- A known vehicle can have a feature and moving position readings. If the publisher doesn't identify the vehicle, keep the position as a reading about a place. Don't infer persistent vehicle IDs from successive points.

## Alerts and hazards

Distinguish an issued alert from the event it describes and any road closure it causes. For Common Alerting Protocol (CAP) warnings, `effective` concerns the message, `onset` the hazard. A forecast may begin after the warning expires. A US National Weather Service alert can stay in force until a later `ends`. Keep the source times in `details.cap`. An earthquake's tsunami flag alone isn't a warning.

One CAP message can carry several languages. Separate information blocks that differ in more than language can share a `groupId`. CAP uses latitude then longitude. GeoJSON reverses that order.

A satellite fire pixel is a transient `fire.frp` observation. Keep its quality fields when aggregating it. [Grid cells](storage.md#exact-fire-density-cell-suppliers) count detections, not distinct fires.

## Registry

`@openconditions/model` supplies the kernel and validation functions. Each `model-<domain>` module registers kinds, vocabularies, properties, effects and mappings. `@openconditions/model-registry` assembles these into `productionRegistry()`. Only a subset of the registered concepts have an [ingest adapter](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/src/domains.ts). A test-only mapping or an export crosswalk doesn't imply a live source or HTTP endpoint.

To inspect the registry in a [built checkout](development.md), run this from `packages/model-registry`.

```bash
node --input-type=module -e '
  import { productionRegistry } from "@openconditions/model-registry";
  const registry = productionRegistry();
  console.log(registry.properties().map(p => p.code));
'
```

Use the [generated tables](registry.md) to check property units, subjects, retention and crosswalks. A shared trait such as `field_device` lets one property apply across modules. When adding a code, review mappings in both directions. Several incoming codes can map to one internal classification. An exporter may need a separate rule.

### Drafts and stored records

Parsers return drafts. Validate them with `registry.validateDraft`. The writer derives domain, canonical identity, originating instance and content hash, assigns revision and recording time, then validates the stored record. Supplying derived fields in a draft fails validation. Freshness, reporter evidence and graph matching can change without a new content revision. See [storage and retention](storage.md).

### Versioning

Registry entries use major and minor versions. The wire field `v` carries the major for details, effects and structured results. Add an optional field in a minor change. Removing, renaming or changing a field's type needs a new major. So does accepting more values in a field older readers check against a closed set, since they reject the new ones. A newer minor only lets them drop unknown fields. An incompatible change to a kernel field raises the kernel major and leaves the majors of kinds alone. Check [peer compatibility](federation-protocol.md) and stored data before switching. Services check stored kinds and properties against the running registry at startup.

### Published artifacts

Run `pnpm gen:model` and review both [schemas](https://github.com/OpenConditions/openconditions/tree/main/packages/model-registry/schemas) and the [registry reference](registry.md). `pnpm check:model` checks for stale or removed entries. A server exposes the schemas it actually uses at `/schemas/index.json` and the paths it lists.
