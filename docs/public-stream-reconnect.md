---
title: Follow live situations
description: Read server-sent events, handle removals and rebuild a public map after a disconnect.
---

# Follow live situations

Use `GET /stream` for a changing view of public situations. This example follows the area around Helsinki.

```bash
curl -N 'http://127.0.0.1:4100/stream?bbox=24,60,25,61'
```

Leave the connection open. When nothing changes you can see `: ping` comments. Press Ctrl+C to disconnect. You can filter by `bbox`, `kind`, `excludeKind`, `type`, `domain`, `source`, `origin` and `minSeverity`. The stream excludes observations and an operator token doesn't broaden it. Of [records from peers](api.md#records-from-peers) it sends those you may display. Before you warn anyone of one, ask `/situations` with `use=alerts`.

## Update a local view

A `situation` event carries a full JSON record. Insert it or replace the record with the same ID. A `remove` event carries `{"id":"…"}`. Read the ID from the JSON body. A removal has no SSE `id` field. A removal means the record left the current selection. It needn't mean that the publisher deleted it.

Every match is followed or none is. If the selection holds more than 20,000 situations, or more than the memory the server keeps for streams, the request gets HTTP 413. A selection that grows past a limit while you follow it ends with a `limit` event, and the connection closes.

```text
event: limit
data: {"reason":"too_many","message":"too many situations match; ask for a smaller area, fewer kinds or one source"}
```

Nothing is removed for a limit, so what you were sent may still hold. Mark it as no longer updated. With `too_many`, narrow the filters before you connect again. `no_room` means that the server needs its memory for other streams, so wait 30 seconds and try again. `EventSource` reconnects by itself after a `limit` event and stops at HTTP 413.

The stream sends a record again when its deadline, evidence, origin or credits change, even if its words stay the same. Drop a record yourself once its `freshness.expiresAt` passes. Recheck [paged situations](api.md#get-road-events) periodically even if the connection stays open. A new connection sends current matches again. The server polls about every 15 seconds, once for all streams with the same filters. A failed poll retains the previous view and retries. A client that reads slowly skips versions that were replaced before their turn. One that takes in less than 32 KiB a second on average while the server has something to send is disconnected, after 30 seconds at the earliest.

## Reconnect after a gap

For a `situation` event the SSE ID is the record ID. Several changes can share it. The server ignores `Last-Event-ID` and rejects `cursor`. A record removed while you were disconnected won't have a removal event on the new connection.

For a temporary overlay, clear or mark old markers stale whenever the connection opens and rebuild them from incoming events. If the application must account for missing records, reconcile against [paged situations](api.md#get-road-events) periodically and after reconnect. Keep changes that arrived during the refresh and repeat the comparison when uncertain.

There is no end-of-snapshot event. Keep the area small. For durable exchange between operators, [read the source from a peer](federation-onboarding.md).

## When events don't arrive

Compare the same filters on `/situations`. Check [proxy buffering and timeouts](reverse-proxies.md#event-streams) if events arrive in bursts. A client may open 4 streams at once, and all clients together 100 per process (`STREAM_MAX_CONNECTIONS`). On HTTP 503 wait the indicated 30 seconds before retrying. HTTP 413 means that [too much matches](#update-a-local-view).

To measure connection and reconnect costs with disposable PostGIS, run the [stream benchmark](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/src/__tests__/bench-public-stream.integration.ts) from a [built checkout](development.md).

```bash
pnpm --filter @openconditions/ingest exec tsx src/__tests__/bench-public-stream.integration.ts
```
