---
title: Set up a development checkout
sidebar_label: Development setup
description: Build the TypeScript packages, trace a request and choose checks for your change.
---

# Set up a development checkout

For a documentation change you can [build the site on its own](documentation.md). To work on ingest, install Git, Node.js 26 and pnpm 12.30.1. You need Docker for database tests. Run commands from the repository root unless a guide says otherwise.

```bash
git clone https://github.com/OpenConditions/openconditions.git
cd openconditions
pnpm install --frozen-lockfile
pnpm build
```

The build produces the package exports that services and scripts import. Rebuild after changing a dependency. To test against a real source, continue at [Prepare a temporary database](getting-started.md#prepare-a-temporary-database). Use a new database for experiments. An existing installation depends on its saved identity and secrets key.

## Trace one record

Take a road closure. Find its feed ID in [the catalogue](https://github.com/OpenConditions/openconditions/tree/main/feeds). The declaration selects an endpoint, access rules and a parser.

1. [Ingest](https://github.com/OpenConditions/openconditions/tree/main/services/ingest/src) schedules the poll. The [ingest framework](https://github.com/OpenConditions/openconditions/tree/main/packages/ingest-framework/src) applies request and attribution rules. [Inspect a sample](feed-inspection.md) before changing the parser.
2. The feed's [importer](adding-feeds.md#when-a-parser-is-missing), a child process of ingest, turns the response into drafts. Check [the model](model.md) for what belongs on the situation and what belongs on an effect. For a new source, follow [Add a feed](adding-feeds.md).
3. [Storage](https://github.com/OpenConditions/openconditions/tree/main/packages/storage/src) writes validated records. Check [snapshot and revision rules](storage.md) before changing identity, expiry or withdrawal. A closure can appear on the map even if [binding](graph-binding.md) cannot identify the road.
4. Check [situation routes](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/src/api/situation-routes.ts) for queries and exports, [publish routes](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/src/publish-routes.ts) for status and routing, and [publishers](https://github.com/OpenConditions/openconditions/tree/main/packages/publishers/src) for output formats. Compare the public response with [the API contract](api.md). Test filtering and attribution with more than one supplier.

For changes outside ingest, start with the [OpenMapX extensions](https://github.com/OpenConditions/openconditions/tree/main/integrations), [Python OpenLR resolver](https://github.com/OpenConditions/openconditions/tree/main/services/openlr-resolver) or [federation protocol](federation-protocol.md).

## Check a change

Run a focused test while you work. For example, to check the code that renders the feed credentials table, run

```bash
pnpm exec vitest run --project unit scripts/__tests__/gen-credentials-lib.test.ts
pnpm check-credentials
```

Use fixtures for repeatable tests. [Live checks](feed-liveness.md) send traffic to publishers and may spend a quota. If a format changes, check the exported bytes with an independent reader where available.

Follow the [quality bar](https://github.com/OpenConditions/openconditions/blob/main/CONTRIBUTING.md#quality-bar) for the full set of checks, release information and pull request requirements. Read the [contributor agreement](https://github.com/OpenConditions/openconditions/blob/main/CONTRIBUTING.md#licensing-and-the-cla) before submitting.
