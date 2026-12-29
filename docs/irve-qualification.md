# French charging base qualification

`fr-irve-charging` joins three public files: the static and the dynamic consolidations of the national access point (transport.data.gouv.fr) and the QualiCharge tariffs. None of them is under our control, and the static base has already been replaced once. Follow this page before a change of the parser, of an endpoint or of the publisher's schema. It takes a few minutes and publishes nothing.

## What is checked

`scripts/qualify-irve.ts` downloads the three files with the service's own fetch and parses them with its own parser. It then checks what a consumer of charging sites relies on: one site for each site id and each EVSE id, a usable position, each connector under a charge point of its site, each status on a component that exists, and each tariff a connector names among its site's offers. It compares the counts with an earlier report and reads the state the publisher gives of its aggregators.

The report holds counts, and an example id for each problem. The command exits with status 1 when it lists a problem. A problem is a question to answer, not always a defect of this repository: an aggregator that is down is the publisher's, and a position that cannot be right may be the operator's.

The script checks the files, not a deployed instance and not OpenMapX. `pnpm integrations:check` tests the OpenMapX provider when the shape of the records changes.

## Running it

Run it on the version before the change and keep the report, then on the version after it, against the first report. The script uses the built packages, so build them again on each version:

```sh
pnpm build:domains
pnpm exec tsx scripts/qualify-irve.ts --full-files --out before.json
# Switch to the version after the change.
pnpm build:domains
pnpm exec tsx scripts/qualify-irve.ts --full-files --baseline before.json --out after.json
```

The files total some 165 MB, and the command asks for `--full-files` so that it is never run by accident. Allow 2 GB of memory. Run the two close together: the dynamic file changes every few minutes, and the static one every day.

A fall of more than a tenth in the sites, the charge points, the statuses or the offers is reported as a problem. Compare `byStatus`, `rejected` and `skipped` by eye as well: a change of rule moves statuses between values without losing any. Explain every difference in the pull request.

Site ids come from the publisher's station ids. When the publisher renames a station, its site gets a new id and the old one is withdrawn, without a redirect.

## Aggregators

The dynamic consolidation merges several aggregators, so it can answer normally while one of them is down. The report tells them apart:

- `health` is the publisher's own state, from [`?status=1`](https://proxy.transport.data.gouv.fr/resource/consolidation-nationale-irve-dynamique?status=1): whether it could read each aggregator, its rows, and when it last did. An aggregator that is not `OK` is a problem, and so is one that is `OK` with rows but absent from the file. The answer does not say since when one is down.
- `aggregators` holds, for each one, its `rows` in the file, those that are `unplaced`, because the static base does not hold their charge point, or holds it without a usable position, so their status cannot be shown, and `newestAt`, the newest status of a point the base holds. `gireve` publishes once an hour, so its newest status may be almost two hours old.
- `rejected` is the sum of `unplaced`.
- `contradicted` counts the charge points published as unknown because two aggregators state different statuses of them within two hours of each other. An older status that differs is not counted: the newest one stands.

Report a lasting problem to the publisher on transport.data.gouv.fr, with the aggregator's name and the counts.
