---
title: Publish a GeoParquet archive
description: Check the nightly export, serve verified files to mirrors and peers, and remove erased records from retained copies.
---

# Publish a GeoParquet archive

Primary ingest writes four files each night. A mirror can read them without connecting to PostgreSQL, and [readers of the federation outbox](federation-protocol.md#beyond-the-live-window) can use them for older changes. They contain a snapshot of eligible records. To recover the instance, you need a [database backup](backup-restore-upgrade.md).

## Nightly build

The job runs at 03:30 in the process time zone (UTC in the image). It reads all four classes in one database snapshot. Configure primary ingest with the following settings.

| Setting                              | Default          | Effect                                                                                                                               |
| ------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENCONDITIONS_ARCHIVE_DIR`         | `./data/archive` | Output directory. Compose and OpenMapX set `/data/archive` on the ingest volume. Use a writable filesystem that supports hard links. |
| `OPENCONDITIONS_ARCHIVE_KEEP_NIGHTS` | `30`             | Number of distinct dates to keep. `0` keeps all dates.                                                                               |
| `ARCHIVE_CRON`                       | `30 3 * * *`     | Schedule. `off` disables the builds. [Erased records](#erasures) are still taken out of the files kept from earlier nights.          |

Check the ingest log for four `[archive] wrote` lines and any failures to remove old nights or erased records. A write failure leaves the scheduler running, so `GET /status` cannot confirm a successful export. Check permissions and free space on the primary volume if the build fails.

When you [change a source’s origin](federation-onboarding.md#choose-or-switch-the-origin-of-a-source), the instance withdraws the archive listing. Ingest removes the old stable links when it next checks the files. Earlier dated files remain available under the usual retention and erasure rules. Wait for a new build and check the four files before pointing a mirror at them. An instance that receives a source from a peer leaves it out of new archives. If you switch back to local collection, every approved local bulk feed for that source must finish a full poll before the source can appear again. An alias used only by the peer needs no local poll.

After a [restore](backup-restore-upgrade.md#check-archived-copies), the nightly job waits up to seven days after resume for every approved bulk feed to return. If some feeds are still missing, ingest logs a warning and writes dated files with `openconditions:archive_partial=true` in the Parquet metadata. Only feeds read in full since the restore and eligible crowd reports can appear. Ingest leaves the stable names and federation listing empty until it builds a complete set. Keep earlier dated files separate from the new snapshot.

Query the latest files as `openconditions_ingest`.

```sql
SELECT record_class, file_name, bytes, sha256, built_at
FROM conditions.archive_file
ORDER BY record_class;
```

For a complete build, expect four rows with the same recent `built_at`. Verify the served files against their byte counts and SHA-256 digests. Dates in filenames use UTC. Ingest replaces each stable name, such as `archive-feature.parquet`, after writing all four dated files. The links change one at a time. Use the dated files in the query when you need a matching set.

## Files and columns

The files go by the same rule for what is current as the public lists of the [read API](api.md), at the time of the build. A record past its own expiry is left out, and so is one whose source has gone without an accepted poll for [too long](storage.md#publications-and-events). Less is exported than listed, as the paragraphs below the table say.

| Dated file                               | What it contains                                                                      |
| ---------------------------------------- | ------------------------------------------------------------------------------------- |
| `archive-situation-YYYY-MM-DD.parquet`   | Situations, including scheduled ones, unless ended, cancelled or past their end time. |
| `archive-feature-YYYY-MM-DD.parquet`     | Features that have not been decommissioned, with components inside `record`.          |
| `archive-offer-YYYY-MM-DD.parquet`       | Offers that have not passed their end time.                                           |
| `archive-observation-YYYY-MM-DD.parquet` | The latest reading of each series that is still current.                              |

Each [GeoParquet 1.0](https://geoparquet.org) file contains a JSON `record` and a `geometry` column in well-known binary (WKB), with longitude first in CRS84. Use the separate columns for IDs, classification, source, evidence, attribution, revision and time. Each class adds fields such as situation severity or observation property. The [writer](https://github.com/OpenConditions/openconditions/blob/main/packages/publishers/src/record-archive.ts) defines the columns.

The archive excludes peer copies, on-demand results, fused readings, restricted sources and tombstones. A record and its upstream licences must permit public redistribution under the [licence policy](licensing.md). Unknown, unstated and share-alike licences do not qualify. The export strips ineligible merged sources. Preserve attribution when you redistribute the data.

Crowd reports and readings also need unexpired, corroborated or externally resolved evidence. The archive keeps an evidence summary and removes reporter keys. It excludes the evidence ledger and raw payloads. Only sources that enable `extrasFederate` can include approved extra fields.

## Serve the files

Serve only the verified Parquet files over HTTPS. Keep temporary files, raw payloads and the rest of the ingest volume private. OpenConditions writes local files. You supply the static server and any upload to object storage or a CDN.

For federation, make the dated files available at `<baseUrl>/archive` or set `OPENCONDITIONS_FEDERATION_ARCHIVE_URL` on the federation service to their public directory URL. Check that the files are reachable from another network. See [federation deployment](federation-onboarding.md#deploying-it) for routing and mounts.

### Archive links in the federation outbox

`GET /peer/outbox` normally serves the last 24 hours. To meet an older build, it can extend the start of that window by up to 36 hours. Investigate missed builds before relying on an older snapshot.

If settled journal entries after the requested cursor predate the served window, the signed page includes `beyondWindow: true`. Once all four classes are indexed, `archive` gives the build time and each file's URL, byte count and SHA-256 digest. Check the size and digest before using a file. Another OpenConditions instance doesn't import it. It [reads each source under a grant](federation-onboarding.md#pin-the-peer-and-choose-what-to-read) instead.

## Erasures

When you [erase a record](federation-gdpr.md), the index in `conditions.archive_file` is withdrawn in the same transaction. The federation service then offers no file. Primary ingest goes over its directory within seconds and again each night. A file being built meanwhile is checked before it is installed and built again if needed. The same happens when you [restrict a source](feeds.md#change-or-stop-a-feed).

Turning off `extrasFederate` for a source also withdraws the index. Ingest removes the extra fields from that source’s records in earlier files, including the copies served under stable names. It keeps the rest of each eligible record. Turning the setting back on allows new builds to include the fields again. Ingest still removes them from earlier files even if you turn the setting back on before cleanup runs.

Ingest rewrites each dated file and stable name that holds an erased record or one of a restricted source. It reads the result back and compares it with what stands then. The index returns once every file of the latest night has passed, with new digests. A file that cannot be rewritten is deleted. An interrupted run is repeated from the start by the next one. So a dated file can change or disappear after publication, and `ARCHIVE_CRON=off` stops only the builds.

Check for `[archive] could not remove`. It names a file that may still hold the record and could be neither rewritten nor deleted. Fix the permissions or the disk and restart ingest, or remove the file yourself. Your static server reads the directory, so keep distribution off until then. Replace or remove affected files on mirrors and purge cached copies separately.

Files you put back from a backup are checked in the same way at the next start. Erasures decided after that backup have to be [repeated first](backup-restore-upgrade.md#3-reconcile-the-restored-data-while-stopped).
