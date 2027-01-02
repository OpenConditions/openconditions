---
title: Run and maintain ingest
description: Check the polling schedule, split heavy feeds, replace a worker, renew accounts and replay saved payloads.
---

# Run and maintain ingest

Start with one primary process. It serves the [API](api.md), polls [approved feeds](feeds.md) and runs maintenance, including road graph jobs and the [nightly archive](archive.md). Check `GET /status` for an HTTP listener and [verify individual feeds](feeds.md#check-the-result) on `GET /feeds/status`. A healthy listener can serve old data while a poll fails.

## Startup catch-up

A restart does not force an immediate poll. For each scheduled feed, ingest checks its last attempt and last successful network response in the database. A feed with no attempt, or with both times at least one polling interval old, is eligible for an extra poll. A recent failure also counts as an attempt.

Ingest staggers catch-up requests by provider host, starting with a feed-specific delay of up to 59 seconds. A feed skips the extra request if its regular slot comes first or the delay reaches its polling interval. Check the log for `scheduling startup catch-up` or wait for the next regular poll.

Some feeds combine a live endpoint with slower files, such as a daily station list or monthly area shapes. Ingest keeps the accepted copy of these files under `OPENCONDITIONS_RAW_DIR/acquisition` where the source's terms permit it, up to 32 MiB per feed. If an address contains a key, only what it returned is written there, never the address. After a restart ingest reads the files from there. Give each process a volume that survives a restart.

If a copy is missing, too large to keep or older than what another process accepted since, ingest [asks for the file again](feeds.md#change-or-stop-a-feed) within the hour, and sooner if live readings that need it would lapse before that. Until then, a feed that cannot work without the file waits, and one that can publishes what it has. For example, MeteoAlarm warnings that name their area only by a code do not appear without the shapes. `lastError` in `/feeds/status` names the file and the earliest time of the next request.

## A second ingest process

If a large feed keeps missing polls (`skipped_overlap` in [its metrics](monitoring.md)) or delays others, check [memory and database pressure](configuration.md#memory) first. Each process parses and writes one large poll at a time. A poll counts as large if its documents decode to more than a small importer can hold. That is about 7 MiB with 8 GB of memory and never more than 16 MiB. It includes `nl-ndw-flow` and `nl-ndw-traveltimes`, which are 1 to 2 MB on the wire, and large reference tables. Smaller polls take their turns beside it, four at a time. Feeds found in one registry share a turn, so a registry whose feeds are all due at once doesn't hold up the others. Downloads don't wait, and a place and a small importer are kept free for reads of on-demand sources. A separate worker gives expensive feeds their own queue, importers and memory limit.

Each process holds a lease on its role in the database and renews it every few seconds. A second process for the same role normally exits before HTTP startup. If startup stalls, the process stops renewing its lease after 15 minutes. Keep both processes on the same release, database, [identity and key](identity.md) and provider settings. Give each its **own** raw cache and writable volume. Check the [connection budget](database-migrations.md#connection-budget).

For a poll that crossed an update, check `conditions.source_poll_attempt.build`. In a packaged image it records the Core version and a SHA-256 digest of the ingest JavaScript files. A compatible build change lets the poll finish. A change to how the feed is read ends the old attempt as `superseded`.

### Assign the feeds

On a new installation, wait for the primary to become healthy. Then start the worker. It waits without work until you give it a feed.

- **Compose.** Add `heavy` to `COMPOSE_PROFILES` and apply the [Compose settings](compose.md#optional-services).
- **Other standalone deployments.** Start a second process with `OPENCONDITIONS_INGEST_ROLE=heavy`. Use a separate port if both processes share a host network.
- **OpenMapX.** In the instance directory, run `openmapx services enable openconditions-ingest-heavy` and review `openmapx services selected`. Start it with `openmapx services start openconditions-ingest-heavy`, then [apply the new service selection](openmapx.md#older-hosts) to the host.

Credentials you [entered in the instance](credentials.md) are there for both processes. Give the worker those that the deployment provides for its feeds. Then move the feeds with the [`instance` command](feeds.md#approve-feeds), for example `nl-ndw-flow` and `nl-ndw-charging`.

```bash
instance preview --role nl-ndw-flow=heavy --role nl-ndw-charging=heavy
```

Apply the command it prints. The primary finishes or abandons its polls of these feeds and the worker takes them over, both without a restart. To approve a feed and assign it at once, add `--approve`. On-demand feeds stay with the primary.

Check `instance status` for the process of each feed, then look for advancing `lastNetworkSuccessAt` on the primary's `/feeds/status`. The worker's main listener serves only `/status`. The primary reads poll results for both processes from the database, but `missingCredentials` reflects only what the primary can use. `worker.credentials` shows whether the worker had its keys, and with the operator token `worker.running` shows whether a process holds the feed. If the worker is down, its feeds wait. The primary does not take them over. The primary also handles on-demand reads and queued road binding. [Scrape both processes](monitoring.md) for metrics.

### Retire the worker

Give the primary any credentials that only the worker's deployment provides. Then hand the feeds back with `--role <feed>=primary` for each and apply it. They stay approved. Once `instance status` shows that the primary polls them, stop the worker. In Compose, remove the `heavy` profile. Under OpenMapX run `openmapx services stop openconditions-ingest-heavy` before `openmapx services disable openconditions-ingest-heavy` and apply the new selection as above.

A running worker evicts files from its own volume even after a feed moves. Once you stop it, the remaining files stay there. Keep that volume if you need to replay them. If you permanently discard files, [reconcile the raw index](backup-restore-upgrade.md#3-reconcile-the-restored-data-while-stopped) for just the affected sources. Do not mark files missing while a volume is temporarily unavailable.

The worker also deletes from its own volume the raw files that may no longer be kept, for example after you deny a feed or [erase a record](federation-gdpr.md). Once it has stopped, nobody else can. Run [`purge`](#raw-payloads) on the primary to see what is left. If it names the heavy volume, run `purge` once more in a container of the worker that mounts it. If you have deleted the volume with all its copies, run `purge --volume-destroyed heavy` instead. An instance that was [restored from its setup](backup-restore-upgrade.md#restore-the-setup) asks for the volume of its earlier worker in the same way. If no worker ever ran, there is nothing to confirm.

## Rolling deployments

By default, stop the old process and wait for it to exit before starting its replacement. Use this order for a first deployment, for any change to the schema, the importer release of the image, optional network jobs or stored formats, and when turning rolling handover on or off. Follow [the upgrade procedure](backup-restore-upgrade.md#upgrading) for migrations. The supplied Compose files and OpenMapX manifests set `OPENCONDITIONS_INGEST_HANDOVER_MS=0`.

If a standalone platform must see a new listener before stopping the old process, it can overlap compatible replacements. A positive handover timeout **skips migrations and grant refreshes**. The entire migration history must match the build. Use a direct PostgreSQL connection without an `application_name` override. Allow enough connections and memory for both processes.

1. On an already migrated database, stop the current process. Start it with `OPENCONDITIONS_INGEST_HANDOVER_MS=120000`. This gives a replacement two minutes to take over. Allow more than the combined health checks, traffic switch and shutdown grace period.
2. Keep one replica per assignment. Replace one at a time with the same timeout, role, database, credentials, ID and key. Both processes must support handover.
3. Accept HTTP 200 on the replacement's `GET /status`. While the old process owns the work, the new one reports `"work": "standby"`. A standby primary can serve API requests, including reads of the same approved on-demand feeds. It checks the stored approvals again before taking over. Waiting for `active` here would block the rollout.
4. Switch traffic and send the old process `SIGTERM`. It stops timers, drains work and gives up its lease. It exits within about ten seconds, also when a client leaves an answer unread. The replacement takes the lease, closes abandoned polls and starts its jobs. Check for `"work": "active"` and advancing poll times. Polling can pause during the change.

If startup fails, keep traffic on the old process and stop the replacement before retrying. Only one replacement can wait. A timeout stops it and frees its place. After a forced kill, the lease of the old process lapses within 30 seconds and the replacement takes over then. If the original process has stopped, restart one compatible instance. Configure automatic restart because ingest exits when it loses its lease.

## Raw payloads

Where provider terms permit retention, ingest saves distinct decoded responses as compressed files indexed by source and hash in `conditions.raw_payload`. [JMA](jma-ingestion.md) uses its own download cache and skips raw archival. Keep these files private. A poll can succeed even when writing the cache fails. [Storage limits](configuration.md#storage-and-retention) and [eviction rules](storage.md#raw-payloads) determine what you can replay.

Run `node dist/raw.js` with one of these commands inside the ingest container that owns the files. In a checkout, use `pnpm --filter @openconditions/ingest raw` with the same arguments, database connection and raw directory. Replace angle-bracketed arguments and omit square brackets when supplying optional flags.

| Command                                         | Result                                                                                                                                                                              |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `replay <source> --from <time> [--to <time>]`   | Reparse archived situation polls with the current parser. Use ISO timestamps with a time zone. Compare changed, new, missing or unplaced records without rewriting the publication. |
| `pin <hash> [--source <id>] [--fixture <name>]` | Protect a payload from eviction. Without `--source`, this affects every source with that hash. Pinning cannot recover an evicted file.                                              |
| `unpin <hash> [--source <id>]`                  | Allow normal eviction again.                                                                                                                                                        |
| `gc --dry-run`                                  | Preview eviction on this volume. Omit `--dry-run` only after checking the affected payloads.                                                                                        |
| `purge`                                         | Delete from this volume the files that may no longer be kept, and list the volumes that still hold some. Exits with 1 while any are left.                                           |
| `purge --volume-destroyed <role>`               | Record that the volume of `primary` or `heavy` no longer exists. Use it only once the volume and its copies are gone.                                                               |
| `forget-missing <source>...`                    | Preview missing files in the primary volume. [Check all volumes before applying](backup-restore-upgrade.md#3-reconcile-the-restored-data-while-stopped).                            |

For each poll, look for counts of unchanged and changed situations. If the original inputs cannot be reconstructed, the command prints `unavailable` with a reason and skips the comparison. See [replay limits](storage.md#replay).

For a captured file without a running database, [inspect it offline](feed-inspection.md).
