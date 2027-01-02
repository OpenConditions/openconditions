---
title: Read the OpenConditions API
sidebar_label: API requests
description: Find current data, filter and page through records, interpret coverage and choose a public export.
---

# Read the OpenConditions API

You need the base URL of an ingest server. Ask its operator or [run a local instance](getting-started.md). The examples use curl and jq. Replace the local URL with your server's HTTPS address, keeping any path prefix.

## Check coverage

```bash
base=http://127.0.0.1:4100
curl -fsS "$base/sources" | jq '{scope, sources: [.sources[] | {id, domain, restricted}]}'
curl -fsS "$base/coverage" | jq '.coverage[] | select(.country == "FI" and .class == "situation")'
```

`/sources` describes the catalogue. It can name feeds with no data, protected feeds and parents whose children supply the records. The separate `crowd` entry describes local reports. `/coverage` gives an inventory by country, class and kind. For observations, filter by `property` and remember that the country comes from the source catalogue. In each group `lastSuccessAt` is the most recent success and `freshUntil` the earliest freshness deadline across sources. Requests share one count for up to half a minute, and `generatedAt` says when it was made. After a denial, an erasure or another change to what the instance may show, the next request counts anew.

A positive count doesn't guarantee a usable result near you. Like the lists, the inventory leaves out events and tariffs that are over and includes those that have not begun. It can also include records that a licence check removes from a response. [Query your area](#get-road-events) to check.

Use `/openapi.json` for request parameters and response media types. For record schemas start at `/schemas/index.json`. Look up codes at `/taxonomy`. [The registry](registry.md) describes the source checkout. A server may run another version.

## Get road events

This request lists up to two Finnish road situations. Replace the source ID with one from your server.

```bash
page=$(curl -fsS "$base/situations?source=fi-digitraffic-events&limit=2")
printf '%s\n' "$page" | jq '.records[] | {id, kind, validity, source: .provenance.sourceId}'
```

To select an area, use `bbox=west,south,east,north` in longitude and latitude degrees. Quote URLs containing `&`.

```bash
curl -fsS "$base/situations?source=fi-digitraffic-events&bbox=24,60,25,61&horizonDays=0&limit=2" |
  jq '.records[] | {id, validity, geometry: .location.geometry}'
```

The second request excludes future starts. Check `validity` and `geometry` for each match. [Read a record's fields](model.md#fields-to-read-with-care) explains which fields are easily misread. An empty last page looks like `{"records":[],"next":null}`.

Use `kind`, `type`, `subtype`, `minSeverity` or `origin` to narrow situations. A classification such as roadworks doesn't tell you which lane is closed. Read the [effects and their validity](model.md#roads), or use [routing outputs](routing.md).

- Use `at` with an ISO timestamp including its UTC offset to evaluate validity. `horizonDays` limits how far ahead a situation may start, from 0 to 366 days.
- Use `from` and optionally `to` for an overlapping interval of up to 400 days. This includes ended situations but excludes cancellations. Omit `at` and `horizonDays`. Time filters evaluate retained data. To retrieve the newest 500 revisions, use `/history/{class}/{id}`.
- Use `domain=roads` for a road map or navigation. Weather alerts, earthquakes and other hazards are situations too, and are listed unless you name a domain.
- Use `order=closures` if you may stop before the last page. Every situation that closes a road then comes before all others. Send it with each page. The default order is by ID.
- For display, [`dedupe=1`](situation-deduplication.md) can combine reports on the same page. Geometry simplification disables it.

### Read another page

Send the same filters and the previous `next` as `cursor`. Treat it as opaque. Its form can change, and one that no page gave out is answered with 400. Stop when `next` is null. A page can be short, or even empty, while `next` is set, on every list. Records withheld from you are left out of their page. One request to `/features` or `/observations/latest` also looks through at most 20,000 stored entries, which matters if few of them match filters such as `origin`, `since` or `minConfidence`. Collections default to 500 records and accept limits from 1 to 5,000. Data can change between requests.

```bash
cursor=$(printf '%s\n' "$page" | jq -r '.next // empty')
if [ -n "$cursor" ]; then
  curl -fsSG "$base/situations" --data-urlencode source=fi-digitraffic-events \
    --data-urlencode limit=2 --data-urlencode "cursor=$cursor"
fi
```

A single record read uses the **full** ID as one URL-encoded path segment. A literal `#` must become `%23`. The record is under `record`, as it is for a single feature or offer. For a situation, any available binding information stands beside it.

```bash
id=$(printf '%s\n' "$page" | jq -r '.records[0].id // empty | @uri')
if [ -n "$id" ]; then curl -fsS "$base/situations/$id" | jq '.record.headline'; fi
```

### Reuse an answer

A record can be withdrawn at any moment, so no answer stays valid for a stated time. Public answers carry `Cache-Control: no-cache` and an `ETag`. You can keep the body, but ask again before each use and send the tag as `If-None-Match`. HTTP 304 without a body means that your copy still stands. The time an answer was made, such as `generatedAt` or a feed's `timestamp`, is no change by itself. An answer without an `ETag` cannot be asked about, for example `/feeds/status`, the CoMaps download and the live stream.

```bash
curl -fsSG -D headers.txt -o situations.json "$base/situations" -d source=fi-digitraffic-events
tag=$(tr -d '\r' < headers.txt | awk 'tolower($1) == "etag:" { print $2 }')
curl -sSG -o /dev/null -w '%{http_code}\n' -H "If-None-Match: $tag" \
  "$base/situations" -d source=fi-digitraffic-events
```

Expect `304` unless something changed in between. Configure a shared cache or CDN in front of the API to follow these headers. An own rule with a fixed lifetime goes on serving what was [erased](federation-gdpr.md) or restricted.

### Records from peers

If this instance [reads sources from a peer](federation-onboarding.md), collections return its own records first and the received ones after them, under the same cursor. `provenance.instanceId` names the instance a record comes from, and `freshness.expiresAt` says until when it holds without another confirmation. `/observations`, `/history`, [TraFF](traff.md) and [CIFS](cifs.md) cover only what this instance collected itself. A received crowd report always has `evidence.routingEligible: false`.

A peer grants each [use](federation-onboarding.md) on its own. By default `/situations` lists what it lets you display. Before you warn anyone of a situation, ask with `use=alerts`. The answer leaves out received records without that grant, and `freshness.expiresAt` follows the alerts grant. `use=routing` works the same way. Your instance's own records are listed for every use. Stop using a received record at its `expiresAt`, even if your next request fails.

```bash
curl -fsS "$base/situations?use=alerts&bbox=24,60,25,61&limit=2" |
  jq '.records[] | {id, peer: .provenance.originChain[0].instanceId, until: .freshness.expiresAt}'
```

## Find facilities and readings

A [feature](model.md#records) represents a site or object. Observations measure something about it and offers describe tariffs. A measured fuel price is a `fuel.price` observation. This request includes components, the latest readings and tariffs for charging sites.

```bash
curl -fsS "$base/features?domain=charging&canonical=1&expand=components,latest,offers&limit=5"
```

The result can be empty on a road-only instance. `latest` and `offers` are separate maps keyed by feature ID. `/features/{id}` includes components and returns expansions as lists. With `canonical=1`, a cluster of [linked features](model.md#identity-linking) appears once. Omit it for individual source records.

| Request                     | What to use it for                                                                                                           |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `/offers` or `/offers/{id}` | Read tariffs separately.                                                                                                     |
| `/observations/latest`      | Filter current readings by `property`, `domain`, `source` or `since`. Use `canonical=1` for merged readings where available. |
| `/observations`             | Read one series. Pass `subject` and `property`, with `component`, JSON `qualifiers` and `source` as needed to identify it.   |
| `/observations/grid`        | Aggregate one numeric property. Supply `bbox`, `property`, `cellDeg` (0.05 to 5) and `since`.                                |
| `/history/{class}/{id}`     | Inspect retained revisions of a `feature`, `situation` or `offer`.                                                           |

Series reads default to the day ending now. `to` is exclusive. Depending on retention, the response contains raw `records` or aggregated `rollups`. An hour is summarised about six hours after it ends, so rollups stop some time before `to`. `through` names the instant they reach. For what came after it, ask again with a `from` within the last day to get raw records. If the series keeps only its latest value or your chosen resolution is unavailable, the server returns 400. See [retention and historical credit](storage.md#observations).

For latest readings and grids, `minConfidence=nominal` excludes readings explicitly classified as low. `high` excludes nominal readings too. A reading with no confidence classification still passes.

### When a read contacts a publisher

Reads use stored data by default, even with an [operator token](configuration.md#http-access). Public requests, ordinary routing, history, exports and `HEAD` requests always use stored data. For a local-only search, use a local server and send `acquisition=stored` on the four JSON routes below. A remote server still sees your query.

An interactive search can disclose the surrounding area to a publisher. Only a trusted client with operator access and the user's permission for this search should send `acquisition=interactive` and `acquireSource` together. Give the exact IDs of the [approved feeds](feeds.md#on-demand-feeds) the client may contact, separated by commas. An absent or empty list permits none. There are no wildcard matches.

- For `GET /features`, `GET /offers` and `GET /observations/latest`, supply a `bbox` and a matching kind, property or domain. A `cursor`, `at` or `since` always selects stored data. An `origin` filter must include `feed` for a lookup.
- For `GET /features/{id}`, a lookup can refresh an expired feature at its stored position. A canonical ID can refresh expired members from the named feeds within one search budget. A member ID asks about that member alone. An explicit `at` disables the lookup. If the feature is still unavailable, check for `coverage` on the 404 response.

Use `source` to filter collection results. It can narrow which publishers a search contacts, but grants no permission. Conversely, `acquireSource` leaves stored results from other sources visible under the usual access rules. Only participating sources appear in `coverage`.

Check the response's `coverage.sources` when present. `action` says what would help: ask for a `smaller_area`, `wait`, `retry` or have the `operator` set up the source. With `wait`, `retryAfterSec` gives the seconds if they are known. Without an `action`, nothing a reader can do helps. `deadline` means the request stopped waiting and a later read may see fresh data. For `too_many_cells` shrink the box. For `limited` try later. `unavailable` means this server may not contact the provider at the moment. `capped` and `partial` describe the stored answer itself, so repeating the request does not help. `missing_configuration` needs operator action and can appear even when `coverage.partial` is false.

## Choose a format

JSON records preserve the most detail. Public projections omit records or fields the target format cannot express.

| Format                                           | Path and delivery                                                                                                             |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| GeoJSON or GeoJSON-LD                            | Append `.geojson` or `.jsonld` to `/situations` or `/features`. Paged, no on-demand acquisition. Use a JSON-LD 1.1 processor. |
| [DATEX II](datex-conformance.md)                 | `/datex2/situations.xml`. Follow the `Link` header with `rel="next"`.                                                         |
| [TraFF](traff.md)                                | `GET /traff.xml` for snapshots or `POST /traff.xml` for changes. [CoMaps URL](traff.md#download-traffic-for-comaps).          |
| [CIFS](cifs.md)                                  | `/cifs.xml` or `/cifs.json`. One point-in-time feed.                                                                          |
| [Server-sent events](public-stream-reconnect.md) | `/stream`. Current situations followed by changes.                                                                            |

TraFF and CIFS reject paging parameters. On HTTP 413 from a snapshot request, narrow your filters. For a bulk copy of eligible records, ask the operator about [GeoParquet archives](archive.md).

## Access and errors

A normal request reads the public view. Preserve each record's [attribution and upstream terms](licensing.md) when displaying it. The list in `X-Data-License` alone doesn't contain the required notices.

Only trusted server clients should send `Authorization: Bearer <operator token>`. On an instance with `OPENCONDITIONS_OPERATOR_TOKEN` set, a matching token grants access to restricted records and routing data. An invalid bearer token gets 401. With no token configured even bearer requests get the public view. Check `scope` at `/sources`. Public export formats above always keep public visibility. Neither scope exposes a crowd reporter's key.

Keep operator tokens out of browsers, query strings, logs and shared caches. Honor `Vary: Authorization` and `Cache-Control: private, no-store`.

A use of data can be withdrawn at any time, for instance when a publisher changes its terms. If you keep answers or build something from them, read `GET /status` every few seconds. Its `restricted` is another number after each withdrawal. Drop what you kept and read it again then.

- **400** usually identifies an invalid or unknown parameter. Read `issues` if present.
- **404** can mean the record has expired, was erased, is hidden from your scope or never existed.
- **413** means the answer would hold too much. Ask for a smaller `limit`, area or selection. Any read of records can give it, and so can `/stream`.
- **429** means the client's allowance ran out or too many of its requests wait already. Wait for `Retry-After` seconds. [Check proxy trust](reverse-proxies.md) if unrelated callers share a limit.
- **503** with `Retry-After` means the server holds as many answers or streams as it can, or cannot read the situations for a stream at the moment. Try again later.

### Stay within the limits

A client has an allowance of 120 by default, which refills over 60 seconds. Most requests take 1 of it. Folding with `dedupe=1` takes 4 more. Coverage, road conditions, a complete TraFF or CIFS feed and opening a stream take 5, the speed lists 10 and the weekly profiles 20. Each full 2 MiB of an answer takes 1 more, if need be from what is still to refill.

The server works on a few requests of one client at a time and lets up to 24 wait. An answer has to be taken in within 30 seconds plus one second for each 32 KiB, or its connection is closed. Clients are counted by IPv4 address or IPv6 /64 network. The operator token bypasses this public allowance. [Interactive searches](configuration.md#http-access) still have separate limits on requests to publishers. The size limits depend on the server's memory. [The code](https://github.com/OpenConditions/openconditions/blob/main/services/ingest/src/api/bounds.ts) lists the bound of every route.
