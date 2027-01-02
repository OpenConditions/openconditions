---
title: Define endpoints and field mappings
description: Choose roles for a feed, set request limits, handle incomplete downloads and map tabular data to records.
---

# Define endpoints and field mappings

When [adding a feed](adding-feeds.md), check the format in the domain's `src/descriptor.ts` first. The format decides which roles to request, which are required and which decoders it accepts for reference data. Some formats use `sites` and `status` in place of `main`.

For example, [Fintraffic](https://github.com/OpenConditions/openconditions/blob/main/feeds/roads/fi.jsonc) publishes readings every few minutes. The station table that places them can refresh less often.

```jsonc
"endpoints": {
  "main": {
    "url": "https://tie.digitraffic.fi/api/tms/v1/stations/data",
    "headers": { "Digitraffic-User": "OpenConditions/1.0" },
    "cadenceSec": 300
  },
  "sites": {
    "url": "https://tie.digitraffic.fi/api/tms/v1/stations",
    "headers": { "Digitraffic-User": "OpenConditions/1.0" },
    "decoder": "fintraffic-stations",
    "cadenceSec": 21600
  }
}
```

## Requests and limits

Give each role a `cadenceSec` and one of `url`, `urls` or `reference`. A Mobilithek `reference` selects a file by `offerId` and `fileNamePrefix` and requires a `decoder`. It takes no `headers`. For ordinary HTTP requests, set `method`, `body`, `headers` or `gzip` as needed. Keep [credential values](adding-feeds.md#credentials) outside the definition.

Ingest can reuse a reference table for its role's `cadenceSec` and fall back to it if a refresh fails. Changing the account, approval, reader or access terms requires a fresh table. Equivalent public requests may share a table. Ingest drops unused tables and evicts the least recently used tables when the cache reaches 256 MiB.

Use `{utcDate}` for the poll's start date in `YYYYMMDD` or `{utcMinute}` for the minute in `YYYY-MM-DDTHH:MM:00Z`. The URL can look back up to seven days (`{utcDate-7}`) or 1,440 minutes (`{utcMinute-1440}`). For a changes role with `changesSince.param`, the query starts one minute before the last answer's poll or its snapshot. A failed request leaves the starting point in place.

| Setting               | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `requestLimits`       | Record the publisher's `perMinute`, `perDay`, `maxRadiusKm` and `keyScope` (`instance` or `consumer`) as applicable. Standard bulk requests share the minute limit across roles, pages and URLs in the feed. A followed download falls outside this count. Each dispatched request counts against the UTC day, including retries, redirects and later pages. Feeds using the same account share its strictest daily limit. Other installations have separate counters. |
| `acquisitionLimits`   | Bound `requests`, `bytes` and `deadlineSec` across a poll. Count lookups and retries when sizing a poll.                                                                                                                                                                                                                                                                                                                                                               |
| Endpoint `timeoutSec` | Extend the normal fetch timeout for a slow response, including the body. The maximum setting is 900 seconds.                                                                                                                                                                                                                                                                                                                                                           |
| Endpoint `budget`     | Set a response limit with `maxBytes` and `deadlineSec`. A tighter limit can cut off a request before the fetch timeout.                                                                                                                                                                                                                                                                                                                                                |

## Several responses for one role

Use `urls` for a fixed set of resources or `expand` for a comma-separated [credential or setting](adding-feeds.md#credentials). The default `fanout: "all"` requires every response. A failed role can still use an earlier payload in memory. Set `maxPayloadAgeSec` to disallow older copies. Without this limit a held payload can be reused indefinitely. If a required role has no usable copy, the previous publication stands.

Choose `fanout: "tolerant"` only if the publisher's sources can fail independently. Conditional requests are off in this mode.

- For bulk `urls`, each URL contributes its latest usable answer. **When a copy ages out, that URL's records can be withdrawn.** An earlier answer only keeps records from being withdrawn. It makes none of them last longer, so a parser that works out an expiry from the time of the poll has to take `answeredAt(body)` for it instead. If no URL of a live role answers, the poll fails, whatever the other roles said.
- For bulk `expand`, missing responses leave the set incomplete. Ingest can use a held payload or keep the last complete publication.
- For an on-demand cell, a partial write leaves missing records alone.

Charging formats can lose a price file and still update sites and availability. A price can survive only while it belongs to its site. A successful empty price file withdraws the previous prices. A role with `maxPayloadAgeSec` can also lose prices on failure once it has no usable copy. EIPA's `status` supplies availability too, so a failed download can leave both readings unchanged.

A charging `status` URL must return every current state, not a selection or recent changes. Each complete answer ends the availability of charge points that no longer have a state. If more than half would end at once, ingest waits for three complete answers in a row over ten minutes. Each has to state at least half of what the one before it did, and the other way round. Until then, `lastError` says how many readings are kept and since when. If the list of sites itself [waits for confirmation](storage.md#revisions-and-lifecycle), the states go on with the sites last published, and ingest asks for the list again soon. Use the `changes` role for updates where the format has one. KECO's `status` holds changes only and ends nothing.

### Pagination and downloads

Choose the option that matches the publisher's response. Check the [endpoint schema](https://github.com/OpenConditions/openconditions/blob/main/packages/ingest-framework/src/catalog/schema.ts) for permitted combinations.

- `pagination` in `offset` mode advances `skipParam` by record count. Set `pageSize`, `recordsPath` and `maxPages`. In `page` mode the parameter carries a page number starting at `firstPage` (default 1). For XML converted to JSON, `xmlLists: true` accepts a singleton and an absent final list. Set `totalPath` if each page states how many records the whole list holds.
- `pagination.mode: "link"` follows `rel="next"` in the HTTP `Link` header or a body `nextPath`. Use `recordsPath` (default `data`) and `totalPath` if the total is in the body instead of `X-Total-Count`. The next link must ask for the same list. Every query parameter except `offset`, `limit` and `page` has to stay as the feed writes it, so an excluded source stays excluded. Ingest refuses any other link before sending a request. It refuses redirects on every page, including the first. Each page must report the same total, even if the entire list fits on one page. Allow time for retries on throttled GET requests.
- Counted and linked pages must add up. The distinct records have to reach the highest total any page reports, or the poll fails. A record that comes back on a later page fails a snapshot, because the list moved while it was read. If a linked snapshot repeats an ID on one page or lacks a consistent total, ingest keeps the previous snapshot and requests changes from the last covered time. Check that your proxy forwards both `Link` and `X-Total-Count` when the publisher uses headers. A role with `changesSince` may repeat records. If a scheduled catch-up fails alongside a new list, ingest keeps the earlier list and changes until both requests succeed. Set `idPath` to the field with each record's own ID, or to a list of fields where only their combination is unique, such as `["country_code", "party_id", "id"]` in OCPI. Without it ingest compares whole records, so a record that changed between two pages looks new.
- Without `pagination`, ingest still reads what an answer says about its own completeness: a total such as `numberMatched`, `exceededTransferLimit`, a link to a next page or as many records as the requested `limit`. If more records exist than arrived, the poll is `partial`.
- An OCPI party can list its versions and modules. Ingest never follows that list during a poll. To look up a module's URL for the catalogue, run `pnpm --filter @openconditions/ingest ocpi-modules <feed> --versions-url <URL> --version 2.2.1 --module locations` in a source checkout with `DATABASE_URL` set. The first run contacts nobody and prints an approval value for exactly this lookup by this instance. Review the request and add `--approve <value>`. The feed's credentials come from [what the instance holds](credentials.md) and go only to an origin that the feed's endpoints already name.
- `pagination.mode: "since"` handles oldest-first updates with a hard page size and no next link. Set the initial time in the URL, then use `param`, `timePath` and `pageSize` as in [Swiss charging status](https://github.com/OpenConditions/openconditions/blob/main/feeds/charging/ch.jsonc). A full page starts another request from one minute before its latest usable timestamp, or from the timestamp itself to advance. A short page ends the sequence. A future starting point, lack of progress, missing overlap or full final page at `maxPages` fails the poll. Ingest ignores future timestamps when advancing. `changesSince` can replace the initial time on later polls.
- `follow` extracts one download URL from a dotted JSON `path` such as `value.0.Link` or the first capture of a `pattern`. The second GET omits feed authentication and headers that interpolate credentials. The target must pass the same outbound request checks. Pagination is unavailable.
- `unzip` selects entries by regular expression, such as `"entries": "\\.xml$"`. Stored and deflated entries arrive in name order after CRC checks. The default `maxEntries` is 10,000. The inflated byte cap applies per archive. Encrypted entries and ZIP64 fail. The raw store keeps the archive when retention permits. Use this without `each` or pagination.

### Request a detail file for each item

With `"each": { "role": "sites", "records": "features", "field": "id" }`, ingest reads the ID from each feature in another data role and fills in `{item}` in the detail URL. An optional `pattern` captures part of a value. Duplicate items cost one request. Use `keepSec` to reuse responses across polls in the same process.

For directory listings, set `url` to `{item}` and supply `each.links`, one pattern per level. Each first capture must resolve below that directory on the same host. A second capture tracks the version. An unversioned file can stay in memory while listed. Check `revalidateSec` and `maxItems` for long-lived lists. A listing with no matches counts as a failure. A cached copy can cover a failed request. With tolerant fan-out, test how the format handles the shortfall.

The source role cannot itself use `each`. Keep `urls`, `expand`, `follow`, `pagination` and `unzip` off the detail endpoint.

## On-demand cells

Use `accessMode: "on_demand"` for a feature format that declares what it `produces`. [Tankerkönig](https://github.com/OpenConditions/openconditions/blob/main/feeds/fuel/de.jsonc) uses the following limits.

```jsonc
"onDemand": { "cellDeg": 0.25, "ttlSec": 900, "maxCellsPerRead": 4, "probe": [13.4, 52.52] },
"requestLimits": { "perMinute": 1, "maxRadiusKm": 25, "keyScope": "instance" },
"coverage": { "bbox": [5.8, 47.2, 15.1, 55.1] }
```

The grid starts at 0° longitude and latitude. Size cells in degrees so `maxRadiusKm` reaches the farthest corner from the centre. Set the cache lifetime in seconds and a probe point in longitude, latitude order inside the coverage box. The limit per read counts fresh and stale cells. [Wider reads](feeds.md#on-demand-feeds) fetch none.

The URL, body or headers can use the edges `{west}`, `{south}`, `{east}`, `{north}`, centre `{lat}` and `{lon}`, or `{radiusKm}`. Reserve `${field}` for credentials. A cell that reaches past the coverage box is cut to it, so its edges, centre and radius never name a place outside the area an operator approved.

Ingest keeps only what lies in the cell. A format that answers with more declares how far in its descriptor (`cellReach`): `circle` for a search by `{radiusKm}`, or a number of kilometres for objects that stand at their centre and for services that return the nearest places. Records from further away are left out and make the answer `partial`. If nothing lies where it was asked about, the fetch fails. An answer whose records could not be read is `partial` too, never empty.

## Map a table to records

For generic CSV, JSON or GeoJSON, pair `layout` with the domain mapping. Use the [generated schemas](https://github.com/OpenConditions/openconditions/tree/main/feeds/schema) for supported fields and values. For example, this fragment reads the location and name of a [Madrid car park](https://github.com/OpenConditions/openconditions/blob/main/feeds/parking/es.jsonc).

```jsonc
"format": "csv",
"layout": { "delimiter": ";", "encoding": "latin1", "lon": "LONGITUD", "lat": "LATITUD" },
"parking": { "id": "PK", "name": ["NOMBRE"], "lang": "es", "defaultType": "off_street" }
```

Set `records` to the array path. It defaults to `features` for GeoJSON and the root for JSON. Field references use dotted paths like `addresses.0.zip_code` within the record or GeoJSON `properties`. To extract text, use a `field` and a `pattern` with a capture group. For CSV, check the delimiter, encoding and `decimalComma`.

For positions choose `lon` and `lat`, a `point` with explicit order, GeoJSON geometry, a JSON `geometryPath` or a `wkt` point. Set `crs` for projected coordinates. Check a known address on a map before accepting a new mapping.

**Parking.** Map `capacity`, `available` and `occupied` separately. Impossible counts give no reading. Use `liveWhen` to isolate live records. If you map `updated`, specify the time zone. Without a source clock the parser can use the poll time. A reserved area can exist without a known capacity.

**Charging.** Group by site `id`. The first row supplies site information. Distinguish a charge point from its plugs. Use `connectors.row` for [one connector per row](https://github.com/OpenConditions/openconditions/blob/main/feeds/charging/be.jsonc), `columns` for counts by type or `list` for text with named groups. For power, check the unit and leave ranges without a single rating unset.

**Cameras.** Use `id` or [group views by camera](https://github.com/OpenConditions/openconditions/blob/main/feeds/cameras/no.jsonc) with `groupBy` and `viewKey`. Keep travel direction separate from camera bearing. Set `imageHosts` for stills and thumbnails. Verify `imageRedistribution` separately from the rights to the inventory. Use `allowed`, `link_only` or `unknown`. Video streams go directly to the viewer's browser.

**Roads.** Road GeoJSON uses its own `geojson` mapping. Set the feed's IANA `timezone` for local timestamps without offsets. Otherwise these parse as UTC. Date-only bounds include the entire local day. Use `geojson.validityDaysAtMidnight` when midnight represents a date. Set `localTimesMarkedUtc` only with evidence that the publisher put a UTC designator on local times, such as a works notice naming a different start hour. For `datex2-measured`, set `measurementTimePosition` to `start`, `middle` or `end` when the publisher documents where in the measurement period `measurementTimeDefault` lies. A `timeMeaning` in the payload takes precedence. Without either, the time is read as the end.
