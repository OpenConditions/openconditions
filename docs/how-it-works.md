---
title: How OpenConditions works
description: Trace one road report from a publisher to a client and see which services and connections each installation needs.
---

# How OpenConditions works

Suppose a road authority announces works on a motorway. Ingest reads the publisher's feed, checks the entries and stores a **situation** in PostGIS. A client can already show that report on a map. To use it for directions, the client also needs to know which lanes, vehicles and direction the works affect.

```mermaid
flowchart TB
  accTitle: How data reaches an API client
  accDescr: Ingest reads publisher feeds and writes records to PostGIS. The API in the same service reads those records for clients. Optional contributions and federation services share that database.
  P[Publishers] --> I[Ingest]
  I --> D[(PostGIS)]
  D --> A[Ingest API]
  A --> C[Map or client]
  R[Reports] --> D
  F[Peers] <--> D
```

## What to run

For a standalone read API you need primary ingest and [PostgreSQL with PostGIS](database-migrations.md). Ingest applies migrations, serves requests and runs maintenance. You can [try one source](getting-started.md) without a web application, a routing engine or a peer.

Add a service when you need its particular job.

- A [second ingest process](ingest.md#a-second-ingest-process) takes slow feeds off the primary's polling schedule.
- The [contributions API](contributions.md) accepts signed reports and evaluates evidence.
- [Federation](federation-onboarding.md) exchanges eligible records with peers you trust.
- The [OpenLR resolver](https://github.com/OpenConditions/openconditions/blob/main/services/openlr-resolver/README.md) locates encoded references on its own graph. It doesn't build the [road graph for routing](routing.md).

[OpenMapX](openmapx.md) provides the map and can manage local services or query a remote API.

## What a client sees

The operator [approves each feed](feeds.md) before the server contacts its publisher. Public reads and routing use stored records. An [interactive operator search](api.md#when-a-read-contacts-a-publisher) can send the surrounding area to approved on-demand providers named for that search. A cached result or a public export can differ from an operator's current view.

A publisher can change a report, withdraw it or stop answering. Check [freshness and coverage](api.md#check-coverage) before treating an empty result as evidence that a road is open. An instance can store records that it [cannot redistribute](licensing.md).

A road report may mention a closure without enough information to place it on a specific carriageway. OpenConditions keeps the source report and evaluates [which effects can guide a route](routing.md) separately.
