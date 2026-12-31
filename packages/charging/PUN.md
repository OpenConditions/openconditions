# PUN mirror inventory

For quotas, shared storage, the cooldown file and stale leases, see [Run Italy's PUN charging feed](../../docs/pun-qualification.md).

## What the parser accepts

The [acquisition code](../ingest-framework/src/pun.ts) reads the PUN slice of the Cruscotto Italia manifest twice, before and after the municipal downloads. The parser rechecks the generation and every file's size and MD5. It rejects mixed generations, conflicting EVSE IDs, malformed rows and empty inventories. Identical duplicates, including municipal aliases, represent one EVSE. Only a complete accepted generation can withdraw missing inventory from this mirror.

A manifest can contain up to 10,000 `pun/<six-digit-ISTAT>.json` paths and 96 MiB of listed files. Each manifest is limited to 16 MiB and each municipal file to 8 MiB. An acquisition allows 30,006 attempted requests and 384 MiB of response bodies including retries. A conditional 304 requires matching cached bytes. Validators become current only after successful publication. The raw archive and poll history associate each file with the poll that received it, even if a later poll reuses those bytes.

The [AgID transformer](https://github.com/AgID/cruscotto-italia/blob/1b8fa8544a5ef58295838c82bfa8daa13965fef1/etl/sources/pun.py) reads named latitude and longitude fields. The mirror declares no formal coordinate reference system. The adapter uses geographic `[longitude, latitude]` within the publisher's Italy bounds, without substituting municipal centroids. Keep valid five-digit postcodes as strings and omit malformed text from public addresses.

Convert watts to kW for the single maximum-power connector. `n_connettori` cannot reconstruct the connector list. A removed EVSE is decommissioned, a planned one remains planned and other lifecycle states stay unknown. Neither `real_time` nor an active flag supplies availability. Keep payment, tariff, media and personal contact data outside this product. Public projections omit the private diagnostics.

Credit GSE/MASE PUN and Cruscotto Italia (AgID). Retain [the source](https://cruscotto-italia.dati.gov.it/api.html#condizioni), [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) and the normalization, deduplication and representative-connector notice. The [national catalogue](https://www.dati.gov.it/node/view-dataset/dataset?id=0f94f330-69d0-4023-b528-a71ec13799a8) names GSE as holder. The inventory assessment also uses CAD Article 52 and AgID Open Data Guidelines requirement 20. It establishes no private CPO contract. A changed source licence notice requires a new review.

## Replay a local capture

Set `PUN_CAPTURE_DIR` to a writable working copy of a complete capture containing [the expected files](../ingest-framework/src/__tests__/pun-capture.test.ts). Both tests skip without that variable. The second requires disposable PostGIS. Replay writes measurements alongside the capture and makes no live provider requests.

```bash
pnpm exec vitest run --project unit packages/ingest-framework/src/__tests__/pun-capture.test.ts
pnpm exec vitest run --project integration services/ingest/src/__tests__/pun-capture.integration.test.ts
```

Only for an intentional, coordinated full download, run `pnpm exec tsx scripts/qualify-pun.ts --full-generation` from the repository root with `DATABASE_URL` set to the instance database, which holds the shared daily budget. Stop other acquisitions first and point the command at the same coordination directory. It fetches and parses a complete generation without publishing or accepting its cache. It does not create the replay fixture.
