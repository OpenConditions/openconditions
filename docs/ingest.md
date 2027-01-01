---
title: Run and maintain ingest
description: Check the polling schedule, split heavy feeds, replace a worker, renew accounts and replay saved payloads.
---

# Run and maintain ingest

Start with one primary process. It serves the [API](api.md), polls [approved feeds](feeds.md) and runs maintenance, including road graph jobs and the [nightly archive](archive.md). Check `GET /status` for an HTTP listener and [verify individual feeds](feeds.md#check-the-result) on `GET /feeds/status`. A healthy listener can serve old data while a poll fails.

## Startup catch-up

A restart does not force an immediate poll. For each scheduled feed, ingest checks its last attempt and last successful network response in the database. A feed with no attempt, or with both times at least one polling interval old, is eligible for an extra poll. A recent failure also counts as an attempt.

Ingest staggers catch-up requests by provider host, starting with a feed-specific delay of up to 59 seconds. A feed skips the extra request if its regular slot comes first or the delay reaches its polling interval. Check the log for `scheduling startup catch-up` or wait for the next regular poll.

## A second ingest process

If a large feed keeps missing polls (`skipped_overlap`) or delays others, check [memory and database pressure](configuration.md#memory) first. Each process parses and writes one large poll at a time. A poll counts as large if its documents decode to more than a small importer can hold. That is about 7 MiB with 8 GB of memory and never more than 16 MiB. It includes `nl-ndw-flow` and `nl-ndw-traveltimes`, which are 1 to 2 MB on the wire, and large reference tables. Downloads and smaller feeds don't wait, and a small importer is kept free for reads of on-demand sources. A separate worker gives expensive feeds their own queue, importers and memory limit.

Plan a short interruption to move feeds. Each process holds PostgreSQL session locks for its assigned feeds. A second claimant normally exits before migrations or HTTP startup. Keep both processes on the same release, database, [identity and key](identity.md), catalogue, [approved feeds](feeds.md#approve-feeds) and provider settings. Give each its **own** raw cache and writable volume. Check the [connection budget](database-migrations.md#connection-budget).

### Assign the feeds

First [approve the feeds](feeds.md#approve-feeds). Both processes then get two identical settings. `OPENCONDITIONS_INGEST_FEEDS` holds the complete approved selection and `OPENCONDITIONS_INGEST_WORKER_FEEDS` the IDs for the worker. Stop both processes before changing either. For example, move `nl-ndw-flow` and `nl-ndw-charging` to a worker.

- **Compose.** Add `heavy` to `COMPOSE_PROFILES` and set `OPENCONDITIONS_INGEST_WORKER_FEEDS=nl-ndw-flow,nl-ndw-charging` in `.env`. The file passes both settings to both services. The primary leaves these feeds alone even if the profile is off. Apply the [Compose settings](compose.md#optional-services).
- **Other standalone deployments.** Set both variables on both processes and `OPENCONDITIONS_INGEST_ROLE=heavy` on the worker. Give the worker its feed credentials. Use a separate port if both processes share a host network.
- **OpenMapX.** In the [extension settings](openmapx.md), set `ingestWorkerFeeds` to `nl-ndw-flow,nl-ndw-charging`. It reaches both services, as does `ingestFeeds`. Give `openconditions-ingest-heavy` its feed credentials. In the instance directory, run `openmapx services enable openconditions-ingest-heavy` and review `openmapx services selected`.

Start primary ingest first, then the worker. The primary stores what it approved. The worker compares its settings with that and stops with the differing IDs if they disagree. The primary in turn refuses to change a feed that a running worker still polls. Under OpenMapX run `openmapx services start openconditions-ingest openconditions-ingest-heavy`, then [apply the new service selection](openmapx.md#older-hosts) to the host. Recreate a service with `openmapx services update <id>` if you changed its credentials.

The worker's main listener serves only `/status`. Check its startup log for the assigned IDs, then look for advancing `lastNetworkSuccessAt` on the primary's `/feeds/status`. The primary reads poll results for both processes from the database, but `missingEnv` reflects only its own environment. `worker.credentials` shows whether the worker had its keys, and with the operator token `worker.running` shows whether a process holds the feed. If the worker is down, its feeds wait. The primary does not take them over. The primary also handles on-demand reads and queued road binding. [Scrape both processes](monitoring.md) for metrics.

### Retire the worker

Stop the worker before disabling it. In Compose, remove both the `heavy` profile and `OPENCONDITIONS_INGEST_WORKER_FEEDS`. Under OpenMapX run `openmapx services stop openconditions-ingest-heavy` before `openmapx services disable openconditions-ingest-heavy`. Clear the worker list and move any required credentials to the primary. The feeds stay approved. Reapply the primary's settings and verify the next poll. Apply the new selection to OpenMapX as above.

A running worker evicts files from its own volume even after a feed moves. Once you stop it, the remaining files stay there. Keep that volume if you need to replay them. If you permanently discard files, [reconcile the raw index](backup-restore-upgrade.md#3-reconcile-the-restored-data-while-stopped) for just the affected sources. Do not mark files missing while a volume is temporarily unavailable.

## Rolling deployments

By default, stop the old process and wait for it to exit before starting its replacement. Use this order for a first deployment, for any change to the schema, catalogue, approved feeds, worker list, optional network jobs or stored formats, and when turning rolling handover on or off. Follow [the upgrade procedure](backup-restore-upgrade.md#upgrading) for migrations. The supplied Compose files and OpenMapX manifests set `OPENCONDITIONS_INGEST_HANDOVER_MS=0`.

If a standalone platform must see a new listener before stopping the old process, it can overlap compatible replacements. A positive handover timeout **skips migrations and grant refreshes**. The latest applied migration timestamp must match the build. Use a direct PostgreSQL connection without an `application_name` override. Allow enough connections and memory for both processes.

1. On an already migrated database, stop the current process. Start it with `OPENCONDITIONS_INGEST_HANDOVER_MS=120000`. This gives a replacement two minutes to take over. Allow more than the combined health checks, traffic switch and shutdown grace period.
2. Keep one replica per assignment. Replace one at a time with the same timeout, role, database, credentials, ID, key, catalogue, approved feeds and worker list. Both processes must support handover. Pin identical content if you use a [remote catalogue](configuration.md#catalogue-overrides), since each startup fetches it.
3. Accept HTTP 200 on the replacement's `GET /status`. While the old process owns the work, the new one reports `"work": "standby"`. A standby primary can serve API requests, including reads of the same approved on-demand feeds. It checks the stored approvals again before taking over. Waiting for `active` here would block the rollout.
4. Switch traffic and send the old process `SIGTERM`. It stops timers, drains work and holds the claims until exit. The replacement waits for claims and old database sessions, closes abandoned polls and starts its jobs. Check for `"work": "active"` and advancing poll times. Polling can pause during the change.

If startup fails, keep traffic on the old process and stop the replacement before retrying. Only one replacement can wait. A timeout stops it and releases its claims. After a forced kill, SQL may still be running. Check `pg_stat_activity` for the [ingest pools](database-migrations.md#connection-budget) with assignment and process IDs appended to the names. Wait for old sessions to end. If the original process has stopped, restart one compatible instance. Configure automatic restart because ingest exits when it loses the claims connection.

## OAuth2 logins

For a feed using `oauth2-authorization-code`, the operator signs in once and ingest renews the grant. Run the command with the ingest database connection, secrets key and catalogue. For example, from a standalone Compose directory, sign in to EUMETSAT in a private terminal.

```bash
docker compose exec ingest node dist/feed-auth.js login eumetsat
```

Open the printed URL, sign in and paste the authorization code promptly. It expires within minutes. Expect `stored eumetsat`. Check the login and the next poll.

```bash
docker compose exec ingest node dist/feed-auth.js status eumetsat
```

From a source checkout, use `pnpm --filter @openconditions/ingest feed-auth status` to list all grants. The output shows expiries and errors without printing tokens. A missing or refused login needs a new sign-in. This can happen after 30 days of inactivity for EUMETSAT. Ingest retries temporary upstream errors on the next poll.

If you already have a refresh token, import it from a protected file on the host. The command spends it on one refresh and stores the replacement encrypted in `conditions.oauth_grant`. Keep tokens out of command arguments and shell history.

```bash
docker compose exec -T ingest node dist/feed-auth.js import eumetsat < token-file
```

## Raw payloads

Where provider terms permit retention, ingest saves distinct decoded responses as compressed files indexed by source and hash in `conditions.raw_payload`. [JMA](jma-ingestion.md) uses its own download cache and skips raw archival. Keep these files private. A poll can succeed even when writing the cache fails. [Storage limits](configuration.md#storage-and-retention) and [eviction rules](storage.md#raw-payloads) determine what you can replay.

Run `node dist/raw.js` with one of these commands inside the ingest container that owns the files. In a checkout, use `pnpm --filter @openconditions/ingest raw` with the same arguments, database connection and raw directory. Replace angle-bracketed arguments and omit square brackets when supplying optional flags.

| Command                                         | Result                                                                                                                                                                              |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `replay <source> --from <time> [--to <time>]`   | Reparse archived situation polls with the current parser. Use ISO timestamps with a time zone. Compare changed, new, missing or unplaced records without rewriting the publication. |
| `pin <hash> [--source <id>] [--fixture <name>]` | Protect a payload from eviction. Without `--source`, this affects every source with that hash. Pinning cannot recover an evicted file.                                              |
| `unpin <hash> [--source <id>]`                  | Allow normal eviction again.                                                                                                                                                        |
| `gc --dry-run`                                  | Preview eviction on this volume. Omit `--dry-run` only after checking the affected payloads.                                                                                        |
| `forget-missing <source>...`                    | Preview missing files in the primary volume. [Check all volumes before applying](backup-restore-upgrade.md#3-reconcile-the-restored-data-while-stopped).                            |

For a captured file without a running database, [inspect it offline](feed-inspection.md).
