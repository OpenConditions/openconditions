---
title: Troubleshoot missing or stale data
sidebar_label: Troubleshooting
description: Distinguish a failed start, an idle feed, a restricted response and a road event that cannot affect a route.
---

# Troubleshoot missing or stale data

If ingest won't start, read the first error in its log. Under Compose, run `docker compose ps -a` and `docker compose logs --tail 100 bootstrap ingest` in the project directory. Omit `bootstrap` with an external database. Under OpenMapX run `openmapx services logs openconditions-ingest --tail 100`.

## Ingest stops at startup

- **Unknown bootstrap command.** Check [Compose image compatibility](compose.md). The 0.12.0 image doesn't contain the standalone bootstrap command.
- **Login, schema or permission failure.** Check the database host from inside the service, then [verify roles and migrations](database-migrations.md). Don't run ingest as the database administrator.
- **The disk is full.** PostgreSQL logs `No space left on device` and ends, and ingest follows. [Make room and start the database first](capacity.md#if-the-disk-is-already-full).
- **Wrong key or instance ID.** Stop and recover the original [identity and key](identity.md). Keep the database intact. A replacement key can't unlock a backup. Only if the key is lost for good, [replace it](identity.md#if-the-key-is-lost-or-compromised).
- **`importers have 358 MB of memory and need at least 704`.** The container or the machine is too small. The first number is 35% of its memory, here of 1 GB. Give ingest at least 2012 MB, under Compose with `OPENCONDITIONS_INGEST_MEMORY=2g` or more. A machine sold with 2 GB often falls just short. [Large feeds need much more](configuration.md#memory). `OPENCONDITIONS_IMPORTER_MEMORY_MB=704` also lets ingest start, but on such a machine it takes the memory from the rest of ingest.
- **Another process owns the work.** Check for an existing primary or [overlapping feed assignments](ingest.md#a-second-ingest-process) before starting a replacement.
- **The installed importers cannot be read.** The log names the release and the reason. Check that the secrets key is the original one, then [repair or replace the release](importer-releases.md#if-a-command-is-refused).

## Ingest runs and nothing new comes in

`GET /status` answers with HTTP 200 in each of these cases. To hear of them without looking, [set the alerts](monitoring.md#alerting-rules).

- **`"importers": "halted"`.** No importer runs here. `instance status` and the log give the reason after `halted` or `working for no feed`.
  - `importers need Linux 5.9 or later` is about the kernel of the host, which `uname -r` shows. [Update the host](compose.md#if-no-importer-runs) and start ingest again.
  - `importers need Node.js 25 or later` appears only when you run from source. Use Node.js 26, as in the [development guide](development.md).
  - `no importer release is installed yet` means that the release of the image was refused. Read the last decision in `instance status`.
- **`"recovery": "held"`.** The instance or its database was restored. Every other request gets HTTP 503 with `the instance was restored and is still held`. `instance setup status` says from what and what it waits for. Finish the recovery [of the setup](backup-restore-upgrade.md#restore-the-setup) or [of the database](backup-restore-upgrade.md#have-the-instance-go-on).
- **A feed with `"lastOutcome": "held"`.** Its last poll was not allowed to run. `instance status` prints a `held` line under it. `a high-volume poll needs a database limit` means that none is set. Set one with `instance preview --limit database=<size>` and apply it. Look up every other line under [what a held feed waits for](capacity.md#what-a-held-feed-waits-for).

## The server is healthy but the map is empty

Check `GET /status`, then [inspect the poll and query the relevant collection](feeds.md#check-the-result). Replace the example IDs with your own.

1. **No row.** Check the ID in the installed [catalogue](feeds.md). Check `parentSourceId` for a catalogue child. A directory entry may belong to a different version.
2. **No attempt.** Check `acquisition`. A feed contacts nobody until it is `approved`. For `review_required`, [review it](feeds.md#when-a-feed-needs-another-review). For `paused` or `withdrawn`, read the last decisions in `instance status`. Then check whether the source is on demand or assigned to another process. Read `disabledReason` or check [child approval](adding-feeds.md#catalogue-resolvers). A scheduled poll may still be waiting for its first run. If it lists `missingCredentials`, [see what the account needs](credentials.md#if-a-feed-still-waits).
3. **Attempts without usable results.** Check the freshness deadline and last successful publication. An unchanged response can confirm freshness without a new publication. In `endpoints`, look for the one whose `acceptedAt` stays behind. For failed or partial responses, check `lastError`, which `/feeds/status` shows with the operator token only, the worker logs and [provider limits](provider-coverage.md). For situations, [inspect a captured sample](feed-inspection.md) if retention allows. For flow, check [speed readings](speed-coverage.md).
4. **Published but absent.** Compare [coverage and scope](api.md#check-coverage) and try a request with just the source filter. Check the requested time, bounding box, product, permissions and attribution. A successful empty snapshot can be legitimate.

If the JSON record exists, compare the [export format](api.md#choose-a-format) or [route eligibility](routing.md) next. In OpenMapX check whether a [remote endpoint](openmapx.md) overrides local reads.

For incidents affecting more than one poll, [monitor the instance](monitoring.md). When [asking for help](https://github.com/OpenConditions/openconditions/blob/main/SUPPORT.md), include the version, source ID, UTC time, request path and redacted error. Remove locations, credentials, personal data and private payloads.
