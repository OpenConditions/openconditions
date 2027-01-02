---
title: Run Italy's PUN charging feed
description: Coordinate downloads from Cruscotto Italia, handle a long first poll and recover a stalled worker without losing its cooldown.
---

# Run Italy's PUN charging feed

`it-agid-pun-charging` reads GSE/MASE's PUN charging inventory from Cruscotto Italia (AgID). The daily poll needs no key. A first download can take hours because the mirror lists thousands of municipal files.

The feed provides charge point IDs, coordinates, addresses, operators and one representative maximum-power connector. It cannot tell you whether a plug is free, what charging costs or how to pay. A disappearing ID means the mirror stopped listing it. Confirm any closure with the operator.

## Operating budget and coordination

Before [approving the feed](feeds.md#approve-feeds), [declare a database limit](capacity.md#qualify-a-high-volume-feed) and check what else uses the same public IP. [Cruscotto Italia's limits](https://cruscotto-italia.dati.gov.it/api.html#condizioni) cover all clients behind that address. Allow for two municipal requests per second and eight concurrent data connections. Exceeding 3,000 requests in ten minutes triggers a 24-hour block. Repeated blocks can last up to four weeks. Verify the current terms when planning a deployment.

OpenConditions serializes requests, including retries, at most once per second. It respects `Retry-After` across restarts. The database also counts what all passes that begin within a day may spend, 30,006 requests and 384 MiB, so a restart in the middle of a pass starts no new budget. Other clients can coordinate only if they use the same persistent writable directory. Account separately for unrelated traffic.

- By default the worker uses `cruscotto-italia-client` under `OPENCONDITIONS_STATE_DIR`, or `~/.cache/openconditions/cruscotto-italia-client` when unset.
- Set `PUN_COORDINATION_DIR` to select a shared directory. Mount the same storage in every participating container or host. The two [Compose workers](ingest.md#a-second-ingest-process) have separate `/data` volumes by default. Identical paths alone do not share the budget.
- Preserve `budget.json` when replacing a container or moving the feed to another worker.

## Check a download

Use [feed status](feeds.md#check-the-result) and `/features?source=it-agid-pun-charging&limit=1`. The [live feed checker](feed-liveness.md) deliberately skips PUN. A first pass needs every listed file. Ingest checks sizes and digests against the manifest and reads the manifest again before accepting the set.

The default four-hour timeout includes queueing and cooldowns. Set `OPENCONDITIONS_PUN_TIMEOUT_MS` in the worker environment for a slower connection, up to 86,400,000 milliseconds. The request and byte limits still apply. A failed or mixed download leaves the last publication intact. If the first trial ends without a measurement, [the next one begins by itself](capacity.md#qualify-a-high-volume-feed). On the next pass the same process can reuse verified files that still match. A restart loses this progress.

## Recover a stalled worker

If the log says `PUN persisted cooldown exceeds acquisition deadline`, wait for the cooldown. For `PUN coordination lease deadline exceeded`, check whether another client is working. A crashed process can leave a lease that never expires automatically.

1. Read `lease/owner.json`. Check the process ID and start time on every participating host or container. **Do not remove the lease until you know its owner has stopped.**
2. Check storage and permissions. If a cooldown write failed, repair storage and establish the provider's cooldown before proceeding. Invalid persisted state blocks requests.
3. Remove only the abandoned `lease` directory. Keep `budget.json` intact. Start one worker and check its next publication.

Keep the full [feed attribution](https://github.com/OpenConditions/openconditions/blob/main/feeds/charging/it.jsonc), including the licence and the changes to the data. See the [PUN parser notes](https://github.com/OpenConditions/openconditions/blob/main/packages/charging/PUN.md) for what the mirror omits and how to replay a capture.
