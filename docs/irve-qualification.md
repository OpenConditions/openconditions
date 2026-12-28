# French charging base qualification

`fr-irve-charging` joins three public files: the static and the dynamic consolidations of the national access point (transport.data.gouv.fr) and the QualiCharge tariffs. None of them is under our control, and the static base has already been replaced once. This page is the procedure to follow before and after a change of the parser, of an endpoint or of the publisher's schema. It takes a few minutes and publishes nothing.

## What is checked

`scripts/qualify-irve.ts` downloads the three files with the service's own fetch and parses them with its own parser. It then checks what a consumer of charging sites relies on: one site for each site id and each EVSE id, a usable position, each connector under a charge point of its site, each status on a component that exists and with a value OpenMapX knows, and each tariff a connector names among its site's offers. It compares the counts with an earlier report and reads the state the publisher gives of its aggregators.

The report holds counts, and an example id for each problem. The command exits with status 1 when it lists a problem. A problem is a question to answer, not always a defect of this repository: an aggregator that is down is the publisher's, and a position that cannot be right may be the operator's.

## Before deploying

Run it on the version in production and keep the report, then on the version to deploy, against the first report:

```sh
pnpm exec tsx scripts/qualify-irve.ts --full-files --out before.json
pnpm exec tsx scripts/qualify-irve.ts --full-files --baseline before.json --out after.json
```

The files total some 165 MB, and the command asks for `--full-files` so that it is never run by accident. Allow 2 GB of memory. Run the two close together: the dynamic file changes every few minutes, and the static one every day.

A fall of more than a tenth in the sites, the charge points, the statuses or the offers is reported as a problem. Compare `byStatus` and `skipped` by eye as well: a change of rule moves statuses between values without losing any. Explain every difference in the pull request.

## After deploying

1. Wait for a full poll. In `GET /feeds/status`, `fr-irve-charging` must show a recent `lastNetworkSuccessAt`, no `lastError`, and `lastRejected` and `lastSkipped` near the report's.
2. Check the instance itself. The script reads three sample areas (Lyon, Paris and Réunion) from `/features`, with the parameters OpenMapX's charging provider sends, and applies the same rules to the answer:

   ```sh
   pnpm exec tsx scripts/qualify-irve.ts --full-files --baseline before.json --instance https://openconditions.example.org
   ```

3. If the instance has [metrics](monitoring.md), check that each aggregator of the report has its `openconditions_feed_aggregator_records` gauge, and that the alerting rules for silent and shrunk aggregators are loaded.

## Downstream compatibility with OpenMapX

OpenMapX reads this feed through the charging provider of [`integrations/openconditions`](../integrations/openconditions). The script checks the public answer that provider reads. It does not run the provider, and it does not replace the two checks below:

- `pnpm integrations:check` builds and tests the provider against the OpenMapX SDK. Run it when the shape of the records changes.
- After deploying, open a few sites in an OpenMapX that reads the instance: one with live statuses, one with a tariff, and one with several operators at one address. Compare the statuses with the report's rules, and check that a bookmarked site still opens.

Site ids come from the publisher's station ids. When the publisher renames a station, its site gets a new id and the old one is withdrawn, without a redirect. A site saved in OpenMapX under the old id is then no longer found. Count them before a migration by comparing the ids of the two bases, and announce it.

## Aggregator health

The dynamic consolidation merges several aggregators, so it can answer normally while one of them is down. Four signals tell them apart:

- The publisher's own state, at [`?status=1`](https://proxy.transport.data.gouv.fr/resource/consolidation-nationale-irve-dynamique?status=1), says whether it could read each aggregator, and when. The script reports any that is not `OK`, and any that is `OK` with rows but absent from the file.
- `newestAt` is the newest time an aggregator gives a row. `gireve` publishes once an hour, so its newest row may be almost two hours old; the others publish every few minutes.
- `unplaced` counts the rows of charge points the static base does not hold. Their status cannot be shown. A high share means the aggregator, or its operators, do not publish the static data under the same ids.
- `contradicted` counts the charge points two aggregators state otherwise. They are published as unknown. A sudden rise usually means one of them has stopped updating.

Report a lasting problem to the publisher on transport.data.gouv.fr, with the aggregator's name and the counts.

## Recorded run

On 2026-12-28 at 20:28 UTC, the files gave 41,162 sites, 184,549 charge points, 114,517 statuses and 15,473 offers. The publisher reported every aggregator `OK`.

| Aggregator     |   Rows | Unplaced | Contradicted |
| -------------- | -----: | -------: | -----------: |
| `qualicharge`  | 90,686 |        0 |        3,635 |
| `gireve`       | 35,861 |        0 |        3,951 |
| `eco-movement` | 15,120 |    1,748 |          288 |
| `ze-watt`      |    951 |      951 |            0 |
| `mobilygreen`  |    229 |        2 |           62 |
| `chargepoly`   |     28 |       15 |            0 |

This run checked the files, not a deployed instance. The check of an instance is tested against the service's API on the test fixtures.
