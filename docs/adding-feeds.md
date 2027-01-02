---
title: Add or fix a feed
description: Check a provider’s terms, choose a parser, edit a regional JSONC file and validate the catalogue.
---

# Add or fix a feed

If a feed already exists, [check its status](feeds.md#check-the-result) before changing its definition. A missing key, expired reading or restriction on redistribution can explain an empty response.

For a new source, find the exact product and access method. [Catalogue discovery](feed-discovery.md) can help identify duplicates. Check the [reasons for excluding similar sources](https://github.com/OpenConditions/openconditions/blob/main/feeds/README.md#sources-not-taken) before requesting access or copying sample data.

## Licences and terms

Read the publisher's terms for the distribution you plan to use. Check who owns the records and whether images, company information or other embedded sources carry separate terms. Leave names of contact persons and e-mail addresses out of the mapping, as an address can be a person's. An address inside a comment or description is removed from the records of every format, and `[…]` stands in its place. An operator's customer line can stay. Record any account requirement, quota and fees. A website's public availability tells you little about permission to automate requests, keep copies or publish data.

1. Set `license` to the exact ID in the [licence registry](https://github.com/OpenConditions/openconditions/blob/main/packages/ingest-framework/src/catalog/licenses.ts). Use an SPDX ID where available or an existing `LicenseRef-…`. A source without an identified licence needs `NOASSERTION` and `terms` explaining what you know.
2. Set `terms.url` to the publisher's statement covering this dataset and `terms.reviewedAt` to the date you read it. Put review details in `terms.note`. Both appear in `/sources`, so leave private correspondence and credentials out. New enabled feeds need evidence. When you review a previously unevidenced source, remove its ID from [the pending list](https://github.com/OpenConditions/openconditions/blob/main/feeds/rights-pending-review.json).
3. Record any differences from the licence in `terms`. The fields `display`, `redistribution`, `derivedRedistribution`, `commercialUse`, `retention`, `attributionRequired` and `changeNotice` override the corresponding defaults individually. An omitted field inherits the default. An explicit `null` means unknown.
4. Write the required credit in `attribution`, the licence link in `licenseUrl` and any mandatory display notice verbatim in `terms.notice`. The only credit placeholder is `{year}`, the UTC year of the reading, falling back to the poll year. Catalogue listings use the current year. Set `privacyUrl` and give a public HTTPS `homepage` if the origin of the first data URL is unsuitable or cannot be derived.

For example, [Tankerkönig](https://github.com/OpenConditions/openconditions/blob/main/feeds/fuel/de.jsonc) has a CC BY licence and additional conditions on who can obtain or pass on the data. Its catalogue entry sets `redistribution` to `false`. Check the resulting [permissions and attribution](licensing.md) for each intended use. The public API excludes share-alike feeds and feeds without an evidenced redistribution grant.

## Region files

Choose a format from the domain's `src/descriptor.ts`. Look for an existing feed with the same product, payload structure and update rules. If the format already fits, edit the [catalogue](https://github.com/OpenConditions/openconditions/tree/main/feeds) without changing the parser.

Use `feeds/<domain>/<region>.jsonc` with a lower-case ISO 3166-1 alpha-2 country code, `eu` or `global`. Keep `$schema` relative to the region file. The optional `maintainers` list belongs to the region file. Each entry needs `name` and `github`. Comments and trailing commas are allowed. The following example shows how [Luxembourg's CITA feed](https://github.com/OpenConditions/openconditions/blob/main/feeds/roads/lu.jsonc) connects a DATEX II publication to its parser. When adding another feed to a file, append just its object to `feeds`.

```jsonc
{
  "$schema": "../schema/roads.schema.json",
  "feeds": [
    {
      "operator": "cita",
      "product": "events",
      "name": "CITA (Luxembourg)",
      "tier": "authoritative",
      "format": "datex2",
      "endpoints": {
        "main": { "url": "https://cita.lu/info_trafic/datex/situationrecord36", "cadenceSec": 300 },
      },
      "freshnessWindowSec": 900,
      "snapshot": {
        "completeness": "complete",
        "rootElement": "payload",
        "publicationElement": "payload",
        "publicationType": "SituationPublication",
        "recordElement": "situationRecord",
      },
      "license": "CC0-1.0",
      "licenseUrl": "https://data.public.lu/en/datasets/cita-evenements-trafic-en-datex-ii-v3-6/",
      "terms": {
        "url": "https://creativecommons.org/publicdomain/zero/1.0/",
        "reviewedAt": "2026-09-11",
        "note": "Reviewed against the data.public.lu CITA DATEX II v3.6 dataset.",
      },
      "attribution": "CITA (Luxembourg)",
      "privacyUrl": "https://data.public.lu/en/pages/legal_notice/",
    },
  ],
}
```

Use `authoritative` for a publishing authority and `aggregator` for a relay. Unless you supply `coverage`, a country file implies that country and `eu` or `global` implies no particular area. Set `coverage.countries` to upper-case codes such as `["DE-NW"]` for narrower coverage. A `bbox` uses west, south, east, north in degrees.

### Feed IDs

The ID joins the region, subdivision, operator, qualifier and product with hyphens, omitting `global` and unset fields. In `roads/lu.jsonc`, `cita` plus `events` gives `lu-cita-events`. Use lower-case letters and digits for each token. A subdivision can be a city slug. Use a qualifier of one or more hyphen-separated tokens to distinguish feeds such as `ca-on-511-events` and `ca-on-511-construction-events`.

Keep published IDs stable. They identify records, status and credentials across upgrades. Changing the file's region can change every ID in it.

### Updates and withdrawals

Set `cadenceSec` per [endpoint role](feed-endpoints.md). `freshnessWindowSec` is the source freshness window. A particular record can expire sooner. For sources queried by location, configure [on-demand cells](feed-endpoints.md#on-demand-cells).

**A complete snapshot can withdraw records the publisher leaves out.** Verify how the publisher reports removals, empty results and interrupted pagination. Check that the parser accounts for skipped records, unsupported values and missing locations. A successful response or a matching row count alone cannot show whether a missing record means deletion. Use the format's partial publication support where appropriate and test what happens after a failed poll or restart. The [provider examples](provider-coverage.md) illustrate different expiry and withdrawal rules.

Ingest withdraws absent records only when nothing casts doubt on the answer. If a paged response lacks proof of coverage, ingest keeps the previous publication and retries from the last covered update. A failed detail file or an optional role that did not answer can still allow a partial publication. Some roles only describe what the others list, such as the shapes of warning areas. The format's descriptor marks them as `beside`, and records still end while such a role is missing. In both cases ingest gives the reason as `lastError` in [`/feeds/status`](monitoring.md). Where the publisher states a total in an unpaged file, set `snapshot.totalCountPath` and point `snapshot.idPath` at each record's own ID.

A complete snapshot that replaces more than half of the stored records with others is held back like one that [drops to zero](storage.md). This concerns two or more places or at least 20 situations. An entry that nobody can read counts as listed. Ingest publishes the replacement once three complete answers in a row, over ten minutes, go on with the same list. Two answers do if neither would be held back after the other, so reports that open or close in the meantime change nothing. A list whose entries get new IDs every time, or one that keeps changing places with another, is never confirmed. Set `renewsIds` to `true` only for a publisher that gives the same things new IDs as it goes. A format that always does so says it in its descriptor (`completeness.ids`).

A CSV or text table has no end mark. If a transfer stops at the end of a row, what arrived is a valid, shorter table. Ingest therefore also holds back a complete snapshot of such a format when it has half as many records as before or fewer, and asks for the same confirmation. A smaller cut can pass and withdraw the missing records until the next whole answer. Where the publisher states the number of rows, check it in the parser.

Keep only necessary source fields in `extrasAllow`. Leave `extrasFederate` off unless the rights and data justify sharing them. Set `rawRetention` to `none` to exclude raw bodies, or choose `situation`, `observation` or `reference` within the permitted retention policy. Check [raw storage](ingest.md#raw-payloads) separately from the rights to show a record.

### Terms and reviews

Operators [approve each feed](feeds.md#approve-feeds) on the terms and requests you write here. A changed licence, right, notice, terms address, request URL, credential, on-demand cell or request limit makes them review it again. Cadence, timeouts, wording, the review date and `terms.note` do not. If a publisher changes its terms at the same address, or serves another dataset there, set `terms.revision` to a new value such as the date of the change. List any request the service makes outside the endpoints under `alsoRequests` in the format definition.

Check how the publisher allows automated access as well as the licence. Validation refuses methods a publisher is known to forbid, such as searching [Canadian Datamart listings](provider-coverage.md#canadian-alerts-and-weather). For a feed the [OpenMapX acceptance program](https://github.com/OpenConditions/openconditions/tree/main/integrations/acceptance) uses, read the change and run `pnpm gen:acceptance-reviews`.

## Credentials

Declare field names, never secret values. For example, the following fragment declares a key for one feed.

```jsonc
"credentials": { "api_key": { "title": "Provider API key" } },
"auth": { "kind": "query-key", "param": "apiKey", "credential": "api_key" },
```

Describe how to get a key in `setup`, including the registration URL, steps, cost and restrictions. A field can be `optional` or have a public default. Use `auth` for the provider's authentication scheme or `${api_key}` for a field in a request template. A field can stand in the path, the query, a header or the body. Write the host of an address out in full, without a login, backslash or whitespace, so that a review names the host that is asked. A secret in a query or path can appear in proxy logs.

Every address of a feed that uses a credential has to start with `https://`, those of its login included. Ingest refuses to send one over plain HTTP, also where a link leads there.

Put fields used by two or more feeds in [credentials.jsonc](https://github.com/OpenConditions/openconditions/blob/main/feeds/credentials.jsonc). Refer to them as `@group.field`, for example `@sg-lta.api_key`. A group with a default on every field is treated as non-secret configuration and can serve one feed. Every feed using one OAuth authorization-code grant must declare identical `auth`. The owner of its `clientId` field names the grant.

An operator enters the values by account and field. The account is the shared group, here `sg-lta`, or the ID of the feed that declares the field. For deployments that provision secrets themselves, the image also fixes one variable per field. Its name combines the feed ID or shared group with the field name, converts hyphens to underscores and uses capitals. For example, `@sg-lta.api_key` becomes `SG_LTA_API_KEY`. Catalogue children use the parent ID. Avoid collisions with other fields and their `_FILE` variants. Run `pnpm gen:credentials` after a change. A release can bring a new keyed provider to older images. Operators of those enter its credentials in the instance. See [supplying credentials](credentials.md).

## Generic layouts

For parking, charging or cameras in CSV, JSON or GeoJSON, define a [layout and mapping](feed-endpoints.md#map-a-table-to-records). Road GeoJSON uses its own `geojson` block. Prefer a stable publisher key in `idField`. If the publisher renumbers rows, use `idFields` for a stable combination of values. Falling back to array position can rename all later records after one insertion.

In road GeoJSON, `closed` names the values that close the road to all traffic. It is a list of conditions on the record's fields, and all of them have to hold. Take the values from the publisher's documentation or payloads. Leave out any that also covers a closed lane, one direction or one vehicle class. For example, New Zealand's feed uses this condition.

```jsonc
"closed": [{ "field": "impact", "include": ["Road Closed"] }],
```

The end of a road GeoJSON record, from `validToField` or `validityRangeField`, is read as a plan. If the publisher still lists the record after that time, it stays in force and the date becomes `estimatedEnd`. It ends when it leaves the list. Leave the field out if the publisher also gives a date to events without a known end.

Without `closed`, a record of the type `road_closure` keeps that type and publishes no closure for routing. If the publisher closes a slip road alone, `rampField` names the field that says so. `roadField` and `directionField` take a field, or a field and a `pattern` whose first group is the value.

## Catalogue resolvers

A `catalog` parent points `endpoints.main.url` at a registry. Each resolver belongs to one parent. Without `approvedChildren` the parent handles its own requests at poll time, as with `autobahn-index`. Its children then have to lie on the host of the registry, the only one its review names. With that list, the scheduler uses the named children from the resolver snapshot, as with `wzdx-registry`. An empty list selects none. Other children appear as discovered.

A resolver has two sides. The importer reads the registry and returns the entries it lists. The resolver's `children` function turns them into feeds. It alone decides which URLs may be requested, under which licence, and whether a child is approved. A registry that names a new feed therefore never activates it. If the registry or its importer fails, the snapshot stands.

A child inherits omitted fields, except that a child specifying its own licence must supply its own terms. Approval requires the child's full ID in the list, approved status in the snapshot, a review date and grants for redistribution, derived redistribution, commercial use and retention. A missing or ineligible approved child prevents startup.

## Disabled feeds

To suspend a feed in the catalogue, keep its complete definition and add a reason and the actual date. The date cannot be in the future.

```jsonc
"disabled": { "reason": "Publisher withdrew the open endpoint", "since": "2026-09-30" },
```

A disabled feed still needs a supported format and must pass validation. On your own instance, [replace the definition](configuration.md#catalogue-overrides) under the same ID or [deselect the feed](feeds.md#change-or-stop-a-feed). Check `state` and `disabledReason` in `/feeds/status`. Disabling a feed stops its requests and keeps stored records under the rights the catalogue states now. Enabling it later needs a new review. Review existing copies and downstream obligations separately if the publisher withdrew permission.

## When a parser is missing

A format has two parts in its domain package. An entry in `src/descriptor.ts` says what the format is. It names the endpoint roles, the record classes a parser may return, the facts it needs besides the payload and its family. The parser itself is bound to that entry in `src/importers/<family>.ts`. State what the format's answers prove, such as whether a missing record has ended (`completeness`), whether a status role lists every state (`states`) and whether an empty answer is a valid one. A table without an end mark says so with `end: "unmarked"` under `completeness`. Compare the [charging descriptors](https://github.com/OpenConditions/openconditions/blob/main/packages/charging/src/descriptor.ts) with their [OCPI importer](https://github.com/OpenConditions/openconditions/blob/main/packages/charging/src/importers/ocpi.ts).

To deliver a new snapshot format to an existing image, use the same name for the format and its own TypeScript family. Start with a descriptor from that domain whose products and publication rules fit. The build lists eligible formats under `ordinary` in `release.json`. Check that your entry names the right products and that the [release checks](https://github.com/OpenConditions/openconditions/blob/main/docs/importer-publishing.md#publish-a-release) pass.

The image must already support the complete set of roles and record classes for those products. A simple road closure feed needs only `main`. A charging feed can also use the optional whole status and tariff roles that IRVE uses. You cannot combine roles from different descriptors or add a plan, a checkpoint, a reference decoder, an alias or a new operation this way. A format that needs new host behaviour requires a service image that supports it.

A family is built into one file, its importer, which ingest runs in a [child process](https://github.com/OpenConditions/openconditions/blob/main/importers/README.md#containment) without network, environment or access to other files and processes. Put a format in the family whose code it shares. Give it a new one if it changes on its own. Import `@openconditions/ingest-framework/importer` in parser code. It holds no code that makes requests. Return record drafts, preserve source identities and [account for every answer](#account-for-every-answer). A new format that uses existing kinds, properties and effects changes no published schema.

Some answers are no feed's payload, such as an OpenStreetMap extract, a station's constants or a registry of feeds. Declare an auxiliary operation for one in the domain's `src/auxiliary.ts` and bind it under `auxiliary` in an importer. It reads one body and returns items, each checked against the schema in its declaration. Ingest makes the request and stores the result. See the [roads operations](https://github.com/OpenConditions/openconditions/blob/main/packages/roads/src/auxiliary.ts).

If the next request depends on an earlier answer and none of the endpoint options covers it, declare the requests as `operations` in the descriptor and bind a `plan` beside the parser. The plan names operations and arguments from the answers so far. Ingest builds the URLs and refuses an argument it cannot find in those answers. An ID or a clock the plan reports for an answer has to stand in that answer as well. The plan is the whole poll. It makes every request, at the shortest interval of the feed's endpoints, and the parser reads the `answers` rather than payloads by role. Such a format has the `full` mode only and no reference data. If a bulletin also lists messages nobody reviewed, its plan asks for the others and says in `lacks` how many it left out and which. A plan with a `state` may do the same where no record ends by its absence. The feed status shows that text, and the records it read stand. Building the domain fails for a combination Ingest does not run.

A parser that needs what earlier polls read also declares a `state`. Ingest keeps it and replaces it in the transaction that stores the records, so a poll that fails changes neither. A record ends when an answer of the same poll names it and the parser lists it under `ended`, when its own expiry passes or, for a format whose records are all rebuilt from the state, when the parser leaves it out. Read the [importer contract](https://github.com/OpenConditions/openconditions/blob/main/packages/importer-contract/README.md) and compare [GeoNet's reader](https://github.com/OpenConditions/openconditions/blob/main/packages/hazards/src/geonet/reader.ts).

### Account for every answer

A list of nothing ends every record of a feed. A sign-in page, a file cut in the middle or an error object lists nothing either, and must never pass for one. So a parser says of each body it receives that it read the body as far as the list the format must hold. If it leaves one out, the importer refuses the whole result. The poll fails, the last publication stands and `lastError` gives the reason.

Use the helpers from `@openconditions/ingest-framework/importer`.

- `readList(body, what, path)` parses JSON and returns the list at `path`, or the document itself if it is the list. It throws if there is none. `what` names the answer in the error. An empty list is a valid answer.
- `readAnswer(body, what, find)` does the same for an answer that holds something other than one list.
- `accountForTable(body, text, header, rows)` is for a table whose header you have checked. It throws if the text stops inside the last row.
- `accountFor(body)` is for any other encoding. Call it once you have checked the root element, the version and the end of the document.
- `setAside(sourceId, body)` leaves out a body that cannot be read and counts it as malformed. Use it only if its loss ends no record and no state, such as details of something another answer lists. If a poll reads many files and each holds records of its own, pass `"records"` as a third argument. The other files are published, and a record that is missing may be in the one left out.

The same goes for one entry of a list. Never drop it silently and never let one broken entry fail the whole answer. Say what its loss means, and ingest [keeps the record it is about](storage.md#revisions-and-lifecycle).

- `recordEnded(sourceId, id)` is for an entry whose publisher says that it is over, removed or not for the public. That record ends at once, whatever else of the entry cannot be read. Look for that word before anything else can refuse the entry. A status in a form nobody reads is no such word. If the list can hold two versions of an entry, go by the newer one, over all bodies of the poll.
- `recordOver(sourceId, id, reason)` is the same for a list whose entries have no version to order them by. The record stands if another entry names it that cannot be read. Pass the `reason` if the entry itself is left out, and do not call `recordUnread` for it as well.
- `recordUnread(sourceId, reason, id)` is for an entry that cannot be read but still gives the ID its record is stored under. That record stands as long as the entry is listed. Read the ID before anything else in the entry.
- `recordSkipped(sourceId, reason)` is for an entry that does not say which record it is. Records that go missing at the same time are kept for a few days. Use it also if one part of the ID cannot be read, such as the party of an OCPI location or the data source of a WZDx road event. An entry named by another ID than its record is stored under ends that record. If an entry can have one of several IDs, `statedId` gives the first it states, or none if that one cannot be read.
- `countSkipped(sourceId, reason)` is for a part or a value that is left out of a record you do return, or for a live state.
- `keepPart(sourceId, recordId)` is for an entry that is one part of a situation built from several entries. `recordId` is the publisher's own ID of that part. What is stored of the part stands, and the other parts are updated. Call it in addition to `recordUnread`. For road events `skipEvent` does both.
- `readRecord(sourceId, read, out, id)` reads one entry and takes back what it added to `out` if a field has another type than the format gives it. With an `id` it then calls `recordUnread`, without one `countSkipped`. Nothing stored is kept in the second case. If an entry of its own doesn't give its ID, call `recordSkipped` yourself.

A test changes one field after another in each format's fixture to a form nobody reads, then the ID of an unreadable entry as well, and checks that no record ends. It runs over every format in the [ledger](#add-it-to-the-ledger).

Check a stated count, a minimum size or an end mark where the format has one. A table without any relies on [the check on sudden drops](#updates-and-withdrawals).

### Add it to the ledger

Add every new format and auxiliary operation to the [importer ledger](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/src/__tests__/ledger/ledger.ts) with a fixture and the records it gives. Its test fails while an entry is missing. It also gives each format a sign-in page, an empty body and a cut one, alone and among the other answers of the poll, and expects an error every time. If a format really can't tell one of them, name it under `passes` with a comment that says why. Put the publisher's own empty answer under `nothing` if the format can have one.

Counts show that a payload was read, not that it was understood. Read a few records of the fixture yourself and write down what they say in the [facts of the domain](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/src/__tests__/ledger/facts). State whether the road is closed, the direction, the start and end with their time zone, one limit with its unit and the name. Take the values from the payload and the publisher's documentation, never from the parser's output. Once a domain has facts, each of its formats needs them.

### Build and test it

A source checkout builds an importer the first time a poll or test needs it. The importer build stops if a file loads something an importer may not contain, or serves other formats than its descriptors declare. Run `pnpm check-import-boundaries` after adding imports.

Write parsers in TypeScript. A format too large for that can have a native importer instead, as the [DATEX II traffic measurements](https://github.com/OpenConditions/openconditions/tree/main/importers) do. Its descriptor says `target: "native"` and the reader is a crate in `importers/`. `importers/build.sh` builds it, in Docker if the machine has no Rust. A Linux checkout picks up the result. Other systems report the format as unavailable, and there is no second implementation to fall back to. Read the [workspace guide](https://github.com/OpenConditions/openconditions/blob/main/importers/README.md) first.

Add small fixtures you have permission to keep. Record provenance, licence and any reductions alongside them. Exercise malformed and repeated input, time zones, stale data and withdrawals. Where the source can change published records, test the worker and API against disposable PostGIS as well as the parser.

## Checking the catalogue

Run the following from the repository root with dependencies installed.

```bash
pnpm feeds:lint
pnpm check:feed-schemas
pnpm check-credentials
```

Fix errors at the source. When changing fields or the feed schema, run `pnpm gen:feed-schemas`. For credential changes, run `pnpm gen:credentials` and review the example environment, both ingest manifests and [credential reference](feed-credentials.md). Use `pnpm export:atlas --offline` to review the resulting catalogue with the vendored resolver snapshots. Omitting `--offline` contacts live registries and can update those snapshots. After the export, decide whether the public [source directory](source-directory.md) lists a new feed in [its review file](https://github.com/OpenConditions/openconditions/blob/main/atlas/directory/review.json) and run `pnpm gen:directory`.

For incidents, [inspect a captured sample](feed-inspection.md) before making a live request. When provider terms and quotas permit, [check the changed region](feed-liveness.md) and report any skipped feeds or warnings. For the French charging feed, [compare the full files](feed-liveness.md#compare-the-french-charging-files) before and after the change. After restarting ingest, [check the actual publication](feeds.md#check-the-result).
