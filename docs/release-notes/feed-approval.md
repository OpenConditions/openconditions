# Approve feeds before the server contacts a publisher

An empty `OPENCONDITIONS_INGEST_FEEDS` now selects no feed. It used to select every bulk feed that needed no key. On-demand feeds and the nightly Fintraffic requests follow the same selection. The nightly Overpass speed limit lookup is off unless `OPENCONDITIONS_OSM_MAXSPEED_FALLBACK=true`.

- Each entry names one feed and the review of its terms and requests. [`feed-review`](../feeds.md#approve-feeds) shows them and prints the value. Plain IDs only ask for a review and patterns are refused.
- `OPENCONDITIONS_INGEST_WORKER_FEEDS` replaces `OPENCONDITIONS_INGEST_FEEDS_EXCLUDE`, and `OPENCONDITIONS_HEAVY_FEEDS` in Compose. Set it to the same list on both ingest processes, together with the same approved feeds. In the OpenMapX extension it is `ingestWorkerFeeds`.
- `ca-eccc-alerts` is disabled. Ingest refuses to search Canadian Datamart directory listings under any feed ID. There is no live Canadian alerts source for now.
- A fresh database stores feed approvals in `conditions.source_approval`.
- The kernel schema is 2.0. `provenance.sourceFormat` accepts any well-formed label, so an instance can hold records whose parser it lacks. Federation refuses peers on kernel 1. Upgrade both sides. The protocol stays at 0.3.

OpenMapX’s install check uses the workflow’s `instanceId`. When running the acceptance program by hand, pass `--settings --instance-id <id>` to get the approvals for that instance.
