# Validate vehicle restrictions locally

Use the captured Finnish Digitraffic and Dutch NDW records to check that a vehicle condition survives parsing, graph matching and publication. A restriction can be useful on a map even when it cannot safely change a route.

## Run the regression tests

From the repository root, install dependencies and rebuild the workspace first. The tests import workspace packages from `dist`.

```sh
pnpm build
pnpm exec vitest run --project unit \
  packages/roads/src/__tests__/digitraffic-restrictions.test.ts \
  packages/roads/src/__tests__/digitraffic-mixed-restrictions.test.ts \
  packages/roads/src/__tests__/datex-restrictions.test.ts \
  packages/roads/src/__tests__/datex-restriction-time.test.ts \
  packages/roads/src/__tests__/restriction-effects.test.ts \
  packages/roads/src/__tests__/restriction-binding.test.ts \
  packages/publishers/src/__tests__/road-conditions-contract.test.ts \
  packages/publishers/src/__tests__/segment-conditions.test.ts \
  packages/publishers/src/__tests__/situation-datex.test.ts \
  packages/publishers/src/__tests__/situation-traff.test.ts \
  services/ingest/src/__tests__/smoke-road-restrictions.test.ts
```

With Docker available, check publication, freshness, withdrawals, graph changes and expiry against disposable PostGIS.

```sh
pnpm exec vitest run --project integration \
  services/ingest/src/__tests__/road-snapshot.integration.test.ts \
  services/ingest/src/__tests__/restriction-lifecycle.integration.test.ts \
  services/ingest/src/__tests__/restriction-binding.integration.test.ts \
  services/ingest/src/__tests__/ndw-restrictions.integration.test.ts \
  services/ingest/src/__tests__/publish-segment-conditions.integration.test.ts
```

## What to check

**Digitraffic.** Preserve the phase or detour, validity, units, direction and rights of each height, width, length or gross-weight limit. Working hours describe the crew's schedule. They cannot establish when a restriction lapses. The Road 40 width event matches directed segments, but the match alone establishes no restriction extent. Road 7840 lies outside this extract. A disconnected line must stay unbound with `disconnected_geometry`.

**NDW.** The measure in `RWS01_M1080891_NARROW_LANES_D2_WWA` applies to vehicles **taller than 4.5 m**. This tells a driver nothing about clearance for a shorter vehicle. Its two endpoints leave the path ambiguous on the A76 graph. Keep that status. Neither Alert-C nor Digitraffic direction labels establish an OSM `f` or `b` direction.

Read applicability from the measure's `forVehiclesWithCharacteristicsOf` role. Keep `lorry` as a class and `emergencyServices` as a usage. Leave accident participants and obstruction vehicles out. Preserve the publisher's Dutch comments about buses and 3,500 kg as text. The capture supports `greaterThan` for height. It supplies no basis to infer other operators, dimensions, units or exemptions. Preserve unknown status and flag schedules that cannot be represented. A supported weekday recurrence must retain its days.

**Publication.** Inspect the binding and `routing_evidence` of each effect in `/segments/conditions.json`. A current binding may expose a vehicle condition or the reason it cannot route. An ambiguous binding cannot. The [producer contract](../packages/publishers/src/__tests__/road-conditions-contract.test.ts) checks that none of its restriction examples excludes a car route or caps its speed. Keep an independently bound unconditional closure as a positive control.

[DATEX II](datex-conformance.md) can preserve the NDW height comparator and lorry condition. [TraFF](traff.md) omits these closures. The [Finnish phase test](../services/ingest/src/__tests__/restriction-binding.integration.test.ts) checks that its phase restriction stays out of segments, Valhalla, DATEX and TraFF. Stop if an exporter drops a condition while retaining the closure.

## Check a live snapshot

Each [smoke command](../scripts/smoke-road-restrictions.ts) makes one acquisition. Set `DATABASE_URL` to the instance's database. The command reserves its requests there and stops without asking while a poll of the feed runs. Check the source's terms and credentials before contacting it. Keep the output private until you review the source data and rights.

```sh
out=$(mktemp -d)
pnpm exec tsx scripts/smoke-road-restrictions.ts \
  --source fi-digitraffic-events --output "$out/fi"
pnpm exec tsx scripts/smoke-road-restrictions.ts \
  --source nl-ndw-events --output "$out/nl"
```

Read `report.json` for HTTP responses, input accounting, attribution, freshness and vehicle-specific effects. Inspect `display.geojson` for geometry. Validation runs without OpenLR resolution. A complete empty snapshot can pass. A missing restriction kind means it wasn't observed. A partial fetch, invalid envelope or failed registry validation must fail. Investigate unexplained losses or a sudden empty result before accepting a feed change.

To inspect stored rows and [graph binding](graph-binding.md), use a small reviewed road extract and Docker. Each invocation starts a disposable PostGIS container, runs one live poll, writes `database-report.json` and tears down the container. It ignores `DATABASE_URL`.

```sh
graphs=packages/roads/src/__tests__/fixtures/binding
pnpm exec tsx scripts/smoke-road-restrictions.ts \
  --source fi-digitraffic-events --output "$out/fi-db" \
  --database disposable --spine "$graphs/finland-road40/spine.json"
pnpm exec tsx scripts/smoke-road-restrictions.ts \
  --source nl-ndw-events --output "$out/nl-db" \
  --database disposable --spine "$graphs/ndw-a76/spine.json"
```

Most national records fall outside either graph. `bound` counts exact and likely situation matches. Check restriction scope separately. Independent live acquisitions can differ.

## Evidence and fixture rights

The live checks on 2026-09-12 counted source facts. The command now counts effects, so these numbers serve only as context for the captures.

| Source      | Validation snapshot                                                                                                                    | Separate database run                                                |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Digitraffic | 627 accepted, 80 records with 102 facts. 62 width, 28 gross weight, 8 height and 4 length. 76 phase and 26 detour facts.               | 627 published. 1 exact match, 626 outside coverage.                  |
| NDW         | 1,443 inputs, 1,421 accepted, 22 unlocatable. 28 records with evidence, 18 facts including 14 emergency-service, 3 truck and 1 height. | 1,416 published. 9 ambiguous, 10 unresolved, 1,397 outside coverage. |

The Finnish weight and exempted-transport collections were empty during those checks. The unlocatable NDW records had only Alert-C references without a companion table. Use the reduced fixtures for repeatable comparisons. Their manifests retain capture URLs, hashes, modifications and terms.

- [Five roadworks records](../packages/roads/src/__tests__/fixtures/digitraffic/v2-restrictions.manifest.json) from Fintraffic / Digitraffic, CC BY 4.0.
- [Six DATEX records](../packages/roads/src/__tests__/fixtures/ndw/restrictions-v3.manifest.json) from NDW / Rijkswaterstaat, CC0 1.0. Distinct records with the same geometry must remain distinct.
- [Road 40](../packages/roads/src/__tests__/fixtures/binding/finland-road40/manifest.json) and [A76](../packages/roads/src/__tests__/fixtures/binding/ndw-a76/manifest.json) graphs © OpenStreetMap contributors, ODbL 1.0. Their rights are independent of the event feeds.

For an intentional wire change, follow the [fixture update instructions](../packages/publishers/src/__tests__/fixtures/contracts/README.md). Run the producer contract test with `UPDATE_CONTRACTS=1` only outside CI. Review the formatted diff and run both repositories' contract suites. With a sibling OpenMapX checkout, compare the three copies.

```sh
(
  for f in road-conditions-v2 road-speed-cap-v2 road-restrictions-v2; do
    cmp "packages/publishers/src/__tests__/fixtures/contracts/$f.json" \
        "../openmapx/services/data-manager/src/__tests__/fixtures/contracts/$f.json" || exit 1
  done
)
```

Verify the OpenMapX consumer and provider artifact before enabling changed output. If terms, provenance, scope, units, freshness or routing safety fail review, disable the affected event feed or [restore a validated compatible release](backup-restore-upgrade.md). Retain expiry and export safeguards. Neither event feed depends on the other or requires a reset of `nl-ndw-flow`.
