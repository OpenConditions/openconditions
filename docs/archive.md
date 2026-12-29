---
title: Publish a GeoParquet archive
description: Check the nightly export, serve verified files to mirrors and peers, and remove erased records from retained copies.
---

# Publish a GeoParquet archive

Primary ingest writes four files each night. A mirror can read them without connecting to PostgreSQL, and a [federation peer](federation-onboarding.md) can use them to catch up. They contain a snapshot of eligible records. To recover the instance, you need a [database backup](backup-restore-upgrade.md).

## Nightly build

The job runs at 03:30 in the process time zone (UTC in the image). It reads all four classes in one database snapshot. Configure primary ingest with the following settings.

| Setting                              | Default          | Effect                                                                                                                               |
| ------------------------------------ | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `OPENCONDITIONS_ARCHIVE_DIR`         | `./data/archive` | Output directory. Compose and OpenMapX set `/data/archive` on the ingest volume. Use a writable filesystem that supports hard links. |
| `OPENCONDITIONS_ARCHIVE_KEEP_NIGHTS` | `30`             | Number of distinct dates to keep. `0` keeps all dates.                                                                               |
| `ARCHIVE_CRON`                       | `30 3 * * *`     | Schedule. `off` disables both builds and [erasure rewrites](#erasures).                                                              |

Check the ingest log for four `[archive] wrote` lines and any failures to remove old nights or erased records. A write failure leaves the scheduler running, so `GET /status` cannot confirm a successful export. Check permissions and free space on the primary volume if the build fails.

Query the latest files as `openconditions_ingest`.

```sql
SELECT record_class, file_name, bytes, sha256, built_at
FROM conditions.archive_file
ORDER BY record_class;
```

Expect four rows with the same recent `built_at`. Verify the served files against their byte counts and SHA-256 digests. Dates in filenames use UTC. Ingest replaces each stable name, such as `archive-feature.parquet`, after writing all four dated files. The links change one at a time. Use the dated files in the query when you need a matching set.

## Files and columns

| Dated file                               | What it contains                                                                         |
| ---------------------------------------- | ---------------------------------------------------------------------------------------- |
| `archive-situation-YYYY-MM-DD.parquet`   | Situations, including scheduled ones, unless ended, cancelled or past their end time.    |
| `archive-feature-YYYY-MM-DD.parquet`     | Features that have not been decommissioned, with components inside `record`.             |
| `archive-offer-YYYY-MM-DD.parquet`       | Offers that have not passed their end time.                                              |
| `archive-observation-YYYY-MM-DD.parquet` | The latest eligible reading for each series, subject to its validity and source polling. |

Each [GeoParquet 1.0](https://geoparquet.org) file contains a JSON `record` and a `geometry` column in well-known binary (WKB), with longitude first in CRS84. Use the separate columns for IDs, classification, source, evidence, attribution, revision and time. Each class adds fields such as situation severity or observation property. The [writer](https://github.com/OpenConditions/openconditions/blob/main/packages/publishers/src/record-archive.ts) defines the columns.

The archive excludes peer copies, on-demand results, fused readings, restricted sources and tombstones. A record and its upstream licences must permit public redistribution under the [licence policy](licensing.md). Unknown, unstated and share-alike licences do not qualify. The export strips ineligible merged sources. Preserve attribution when you redistribute the data.

Crowd records also need unexpired, corroborated or externally resolved evidence. The archive keeps an evidence summary and removes reporter keys. It excludes the evidence ledger and raw payloads. Only sources that enable `extrasFederate` can include approved extra fields.

## Serve the files

Serve only the verified Parquet files over HTTPS. Keep temporary files, raw payloads and the rest of the ingest volume private. OpenConditions writes local files. You supply the static server and any upload to object storage or a CDN.

For federation, make the dated files available at `<baseUrl>/archive` or set `OPENCONDITIONS_FEDERATION_ARCHIVE_URL` on the federation service to their public directory URL. Check that the files are reachable from another network. See [federation deployment](federation-onboarding.md#deploying-it) for routing and mounts.

### Beyond-window federation backfill

`GET /peer/backfill` normally serves the last 24 hours for tier 0, 30 days for tier 1 and at least 30 days for tier 2. To meet an older build, it can extend the start of that window by up to 36 hours. Investigate missed builds before relying on an older snapshot for catch-up.

If settled journal entries after the requested cursor predate the served window, the signed page includes `beyondWindow: true`. Once all four classes are indexed, `archive` gives the build time and each file's URL, byte count and SHA-256 digest. The receiving instance uses temporary disk space for up to 32 GiB per file. It checks the size and digest before importing that file. It applies the subscription filter to the publisher's own records, starting with features, then processes the live page.

## Erasures

When you [erase a record](federation-gdpr.md), withhold affected copies until you have checked them. The next build checks retained files dated on or before the UTC day of each pending erasure. It looks for locally published situations, features and offers marked `rights_revoked` and local federation erasure entries still in force (30 days). It removes matching record IDs and updates the latest link and index where applicable. A dated file can change after publication.

Check for `[archive] failed to remove erased records`. A failed rewrite remains pending for a later build while the erasure is in force. If builds stop or a decision has expired, reconcile the files manually against your protected log. Replace or remove affected files on mirrors and purge cached copies separately.

After restoring older files, [reconcile completed erasures](backup-restore-upgrade.md#3-reconcile-the-restored-data-while-stopped) before serving them. The database may record an erasure as complete even when a restored file still contains the record.
